/**
 * 极薄无状态飞书通道代理（botmux-proxy）自动化测试。
 *
 * 覆盖风险点：
 * 1. --dump-config 输出契约；
 * 2. ?token= 303 换 cookie + 401 自动刷新重试 + sessionWebUrl 不硬编码 template=modellaunch；
 * 3. cleanPromptForDshWeb（[飞书元信息] 含 chat/bot、话题回复不误展开根消息、显式引用非根消息展开且剥净 @bot）；
 * 4. polishDshLinks 出口裸 DSH URL 与 [http://...](http://...) 自动规整（代码块与可读标题不动）；
 * 5. normalizeMarkdownForFeishuCard 飞书卡片排版规范化（列表后空行、`---` 前后空行与行尾拆段、底部链接防粘连、跳过代码块/表格）；
 * 6. 动态路由：每轮调用 POST /api/personal/project/route-chat（透传 chatLabel），隔离 [系统感知]，统一底部 [打开 DSH 会话](url)；
 * 7. 运行中中断发 session/cancel，闲置挂起退出绝不触发 session/cancel。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DshWebClient } from '../src/dsh-client.mjs'
import { cleanPromptForDshWeb, normalizeMarkdownForFeishuCard, polishDshLinks } from '../src/proxy-server.mjs'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const PROXY_BIN = join(THIS_DIR, '..', 'bin', 'dsh-web-proxy.mjs')

function upgradeToSimpleWs(req, socket) {
  const key = req.headers['sec-websocket-key']
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'))

  const listeners = { message: [], close: [] }
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let offset = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        len = Number(buf.readBigUInt64BE(2))
        offset = 10
      }
      const maskBytes = masked ? 4 : 0
      if (buf.length < offset + maskBytes + len) return
      const mask = masked ? buf.subarray(offset, offset + 4) : null
      const payload = Buffer.from(buf.subarray(offset + maskBytes, offset + maskBytes + len))
      buf = buf.subarray(offset + maskBytes + len)
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      }
      if (opcode === 0x8) { socket.end(); return }
      if (opcode === 0x1) {
        const text = payload.toString('utf8')
        for (const fn of listeners.message) fn(text)
      }
    }
  })
  socket.on('close', () => { for (const fn of listeners.close) fn() })

  return {
    onMessage: (fn) => listeners.message.push(fn),
    onClose: (fn) => listeners.close.push(fn),
    sendText(text) {
      const payload = Buffer.from(text, 'utf8')
      let header
      if (payload.length < 126) header = Buffer.from([0x81, payload.length])
      else if (payload.length < 65536) {
        header = Buffer.alloc(4)
        header[0] = 0x81
        header[1] = 126
        header.writeUInt16BE(payload.length, 2)
      } else {
        header = Buffer.alloc(10)
        header[0] = 0x81
        header[1] = 127
        header.writeBigUInt64BE(BigInt(payload.length), 2)
      }
      socket.write(Buffer.concat([header, payload]))
    },
  }
}

async function startMockDshWeb() {
  let activeToken = 'tok-v1'
  let activeRoutedSession = 'dsh-assist-1'
  const routeChatCalls = []
  const promptCalls = []
  const cancelCalls = []
  const eventStreams = new Map()
  const stateStreams = new Map()
  const wsClients = new Set()

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      const tok = url.searchParams.get('token')
      if (tok !== activeToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ message: 'invalid token' }))
        return
      }
      res.writeHead(303, { Location: '/', 'Set-Cookie': `dsh-auth-mock=${tok}; Path=/; HttpOnly` })
      res.end()
      return
    }

    const cookie = String(req.headers.cookie ?? '')
    if (!cookie.includes(`dsh-auth-mock=${activeToken}`)) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: 'unauthorized' }))
      return
    }

    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}

    if (url.pathname === '/api/personal/project/route-chat' && req.method === 'POST') {
      routeChatCalls.push(body)
      const baseUrl = `http://127.0.0.1:${server.address().port}`
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        role: 'project-assistant',
        dshSessionId: activeRoutedSession,
        groupId: 'custom:102',
        isNew: false,
        project: { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X' },
        webUrl: `${baseUrl}/?template=modellaunch&group=custom%3A102&session=${activeRoutedSession}`,
      }))
      return
    }

    if (url.pathname.startsWith('/api/')) {
      const method = url.pathname.slice('/api/'.length)
      const args = body?.payload?.args ?? {}
      const ok = (value) => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ result: { ok: true, value } }))
      }
      if (method === 'session/prompt') {
        promptCalls.push(args.request)
        return ok({ accepted: true })
      }
      if (method === 'session/cancel') {
        cancelCalls.push(args.request.sessionId)
        return ok({ accepted: true })
      }
      if (method === 'session/projections') {
        return ok({ kind: 'sequenced', asOfSeq: 1, values: { modelSelection: { next: null } } })
      }
      if (method === 'session/selectModel') {
        return ok({ selected: args.request })
      }
    }

    res.writeHead(404)
    res.end()
  })

  server.on('upgrade', (req, socket) => {
    const cookie = String(req.headers.cookie ?? '')
    if (!cookie.includes(`dsh-auth-mock=${activeToken}`)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    const ws = upgradeToSimpleWs(req, socket)
    wsClients.add(ws)
    ws.onMessage((raw) => {
      const frame = JSON.parse(raw)
      if (frame.type === 'open') {
        if (frame.endpoint === 'session/observeEvent') {
          const sid = frame.payload.args.request.address.sessionId
          eventStreams.set(sid, { ws, streamId: frame.streamId })
          ws.sendText(JSON.stringify({ type: 'item', streamId: frame.streamId, value: { type: 'ready' } }))
        } else if (frame.endpoint === 'session/observeState') {
          const sid = frame.payload.args.request.sessionId
          stateStreams.set(sid, { ws, streamId: frame.streamId })
        }
      }
    })
    ws.onClose(() => wsClients.delete(ws))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    baseUrl,
    routeChatCalls,
    promptCalls,
    cancelCalls,
    setActiveRoutedSession(sid) { activeRoutedSession = sid },
    rotateToken(nextToken) { activeToken = nextToken },
    pushEvent(sid, event) {
      const sub = eventStreams.get(sid)
      if (sub) sub.ws.sendText(JSON.stringify({ type: 'item', streamId: sub.streamId, value: { type: 'event', event } }))
    },
    pushState(sid, state) {
      const sub = stateStreams.get(sid)
      if (sub) sub.ws.sendText(JSON.stringify({ type: 'item', streamId: sub.streamId, value: state }))
    },
    async close() {
      for (const ws of wsClients) {
        try { ws.sendText(JSON.stringify({ type: 'end' })) } catch {}
      }
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function spawnProxyHarness(env) {
  const child = spawn(process.execPath, [PROXY_BIN], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const pending = new Map()
  const notifications = []
  let nextId = 1

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`))
        else resolve(msg.result)
      } else if (msg.method) {
        notifications.push(msg)
      }
    }
  })

  return {
    child,
    notifications,
    rpc(method, params) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    waitForNotification(predicate, timeoutMs = 4000) {
      const start = Date.now()
      return new Promise((resolve, reject) => {
        const check = () => {
          const hit = notifications.find(predicate)
          if (hit) return resolve(hit)
          if (Date.now() - start > timeoutMs) return reject(new Error('timeout waiting for notification'))
          setTimeout(check, 20)
        }
        check()
      })
    },
    async close() {
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await new Promise((resolve) => child.once('exit', resolve))
      }
    },
  }
}

test('1. --dump-config emits valid agent-default-model + llm-pi-ai YAML', () => {
  const out = execFileSync(process.execPath, [PROXY_BIN, '--dump-config'], { encoding: 'utf8' })
  assert.match(out, /id:\s*agent-default-model/)
  assert.match(out, /id:\s*llm-pi-ai/)
})

test('2. DshWebClient exchanges ?token= cookie, auto-refreshes after 401, and omits hardcoded template in sessionWebUrl', async () => {
  const mock = await startMockDshWeb()
  const tmpDir = mkdtempSync(join(tmpdir(), 'bmx-client-test-'))
  const logPath = join(tmpDir, 'dsh-web.out.log')
  try {
    writeFileSync(logPath, `Server listening at ${mock.baseUrl}/?token=tok-v1\n`)
    const client = new DshWebClient({ baseUrl: mock.baseUrl, logPath })
    const r1 = await client.routeChat({ chatId: 'oc_test', chatLabel: '  234234群  ' })
    assert.equal(r1.dshSessionId, 'dsh-assist-1')
    assert.equal(mock.routeChatCalls[0].chatLabel, '234234群')

    const fallbackUrl = client.sessionWebUrl('sid-1', 'custom:7')
    assert.ok(!fallbackUrl.includes('template=modellaunch'))
    assert.ok(fallbackUrl.includes('group=custom%3A7'))
    assert.ok(fallbackUrl.includes('session=sid-1'))

    mock.rotateToken('tok-v2')
    writeFileSync(logPath, `Server listening at ${mock.baseUrl}/?token=tok-v2\n`)
    const r2 = await client.routeChat({ chatId: 'oc_test' })
    assert.equal(r2.dshSessionId, 'dsh-assist-1')
  } finally {
    await mock.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('3. cleanPromptForDshWeb includes chat/bot meta, skips thread root pseudo-quote, and strips residual @bot', async () => {
  // (a) 话题内直接回复根消息：不调用 resolveQuoted、不拼 `> 引用消息`、剥净 `@推理bot2`、元信息含 chat/bot
  let rootResolveCalled = 0
  const threadRootRaw = [
    '<botmux_identity>internal</botmux_identity>',
    '<sender name="李洋" email="liyang.112@bytedance.com" open_id="ou_123" />',
    '<message_location message_id="om_reply1" placement="thread" root_message_id="om_root9" />',
    '<user_message>[用户引用了消息 用 botmux quoted om_root9 查看] @推理bot2 帮我看下最新进展</user_message>',
  ].join('\n')

  const cleanedRoot = await cleanPromptForDshWeb(threadRootRaw, {
    botmuxSessionId: 'session-uuid-999',
    chatId: 'oc_234234',
    larkAppId: 'cli_bot_001',
    resolveQuoted: async () => {
      rootResolveCalled++
      return { sender: '不应展开', time: '10:00', content: '根消息原文', resources: [] }
    },
  })
  assert.equal(rootResolveCalled, 0)
  assert.ok(!cleanedRoot.includes('<botmux_identity>'))
  assert.ok(!cleanedRoot.includes('> 引用消息'))
  assert.ok(!cleanedRoot.includes('@推理bot2'))
  assert.ok(cleanedRoot.startsWith('帮我看下最新进展'))
  assert.ok(
    cleanedRoot.includes(
      '[飞书元信息: 发信人=李洋(liyang.112/ou_123) | msg=om_reply1 | thread=om_root9(thread) | chat=oc_234234 | bot=cli_bot_001 | botmux_sid=uuid-999]',
    ),
  )

  // (b) 话题内显式引用非根消息：正常展开引用，并剥净引用后正文首行残留的 `@推理bot2`
  const resolvedIds = []
  const threadNonRootRaw = [
    '<botmux_identity>internal</botmux_identity>',
    '<sender name="李洋" email="liyang.112@bytedance.com" open_id="ou_123" />',
    '<message_location message_id="om_abc123" placement="thread" root_message_id="om_root9" />',
    '<user_message>[用户引用了消息 用 botmux quoted om_q1 查看] @推理bot2 帮我看下怎么回事</user_message>',
  ].join('\n')

  const cleanedNonRoot = await cleanPromptForDshWeb(threadNonRootRaw, {
    botmuxSessionId: 'session-uuid-999',
    chatId: 'oc_234234',
    larkAppId: 'cli_bot_001',
    resolveQuoted: async (id) => {
      resolvedIds.push(id)
      return { sender: '张三', time: '14:20', content: 'H20 压测报错 OOM', resources: [] }
    },
  })
  assert.deepEqual(resolvedIds, ['om_q1'])
  assert.ok(cleanedNonRoot.includes('> 引用消息（张三，14:20）：H20 压测报错 OOM\n帮我看下怎么回事'))
  assert.ok(!cleanedNonRoot.includes('@推理bot2'))
  assert.ok(cleanedNonRoot.includes('chat=oc_234234 | bot=cli_bot_001'))
})

test('4. polishDshLinks rewrites bare and self-titled same-origin DSH URLs while preserving code blocks and readable titles', () => {
  const baseUrl = 'http://10.37.242.122:3096'
  const input = [
    '裸链接：http://10.37.242.122:3096/?group=custom%3A10&session=s1。',
    '自指链接：[http://10.37.242.122:3096/?group=custom%3A10&session=s2](http://10.37.242.122:3096/?group=custom%3A10&session=s2)',
    '已有标题：[查看压测会话](http://10.37.242.122:3096/?group=custom%3A10&session=s3)',
    '行内代码：`http://10.37.242.122:3096/?session=inline`',
    '外站链接：http://10.37.242.122:3080/?session=other',
    '```bash',
    'curl http://10.37.242.122:3096/?session=fenced',
    '```',
  ].join('\n')

  const out = polishDshLinks(input, baseUrl)
  assert.ok(out.includes('裸链接：[打开 DSH 会话](http://10.37.242.122:3096/?group=custom%3A10&session=s1)。'))
  assert.ok(out.includes('自指链接：[打开 DSH 会话](http://10.37.242.122:3096/?group=custom%3A10&session=s2)'))
  assert.ok(out.includes('已有标题：[查看压测会话](http://10.37.242.122:3096/?group=custom%3A10&session=s3)'))
  assert.ok(out.includes('行内代码：`http://10.37.242.122:3096/?session=inline`'))
  assert.ok(out.includes('外站链接：http://10.37.242.122:3080/?session=other'))
  assert.ok(out.includes('curl http://10.37.242.122:3096/?session=fenced'))
  assert.equal(polishDshLinks(out, baseUrl), out)
})

test('5. normalizeMarkdownForFeishuCard prevents list, divider, and footer link sticking while preserving code fences and tables', () => {
  // (a) 列表项结束后紧跟加粗标题或普通段落 -> 补足 \n\n，嵌套子列表与缩进续行保留
  const listInput = [
    '- 协助进度同步',
    '  - 子项 A',
    '  缩进续行说明',
    '- 持续风险跟踪。',
    '**平时怎么用我**',
    '1. 在群里 @ 我提问',
    '2. 派活跑压测',
    '直接说一声即可。',
  ].join('\n')
  const listOut = normalizeMarkdownForFeishuCard(listInput)
  assert.equal(
    listOut,
    [
      '- 协助进度同步',
      '  - 子项 A',
      '  缩进续行说明',
      '- 持续风险跟踪。',
      '',
      '**平时怎么用我**',
      '',
      '1. 在群里 @ 我提问',
      '2. 派活跑压测',
      '',
      '直接说一声即可。',
    ].join('\n'),
  )

  // (b) `---` 分割线前后补空行，行尾粘连 `。---**1. ...**` 与 `。---` 拆成独立段落
  const hrInput = [
    '- 完成压测核对。---**1. 下一步**',
    '观察长稳。',
    '---',
    '已收敛。---',
  ].join('\n')
  const hrOut = normalizeMarkdownForFeishuCard(hrInput)
  assert.equal(
    hrOut,
    [
      '- 完成压测核对。',
      '',
      '---',
      '',
      '**1. 下一步**',
      '观察长稳。',
      '',
      '---',
      '',
      '已收敛。',
      '',
      '---',
    ].join('\n'),
  )

  // (c) 底部 `[打开 DSH 会话](url)` 防粘连（句尾同行粘连 / 单换行粘连）
  const footerSameLine = '有问题直接说一声即可。[打开 DSH 会话](http://10.37.242.122:3096/?session=s1)'
  assert.equal(
    normalizeMarkdownForFeishuCard(footerSameLine),
    '有问题直接说一声即可。\n\n[打开 DSH 会话](http://10.37.242.122:3096/?session=s1)',
  )
  const footerAfterList = '- 第一项\n- 第二项\n[打开 DSH 会话](http://10.37.242.122:3096/?session=s2)'
  assert.equal(
    normalizeMarkdownForFeishuCard(footerAfterList),
    '- 第一项\n- 第二项\n\n[打开 DSH 会话](http://10.37.242.122:3096/?session=s2)',
  )

  // (c2) Markdown 标题行（^#{1,6}\s+）紧跟列表项或普通非空行 -> 自动在标题前补 \n\n
  const headingInput = [
    '- 历史对话都还在。',
    '### 2. 怎么重新绑定',
    '直接说一声即可。',
    '## 补充说明',
    '- 条目 A',
    '  ### 3. 缩进标题也不粘连',
  ].join('\n')
  const headingOut = normalizeMarkdownForFeishuCard(headingInput)
  assert.equal(
    headingOut,
    [
      '- 历史对话都还在。',
      '',
      '### 2. 怎么重新绑定',
      '直接说一声即可。',
      '',
      '## 补充说明',
      '',
      '- 条目 A',
      '',
      '  ### 3. 缩进标题也不粘连',
    ].join('\n'),
  )

  // (d) 严格跳过围栏代码块（``` 与 ~~~）、行内代码、URL 与 Markdown 表格，且满足幂等性
  const protectedInput = [
    '行内代码 `---` 与链接 https://example.com/a.---b 保持原样。',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    '| TTFT | 120ms |',
    '',
    '```markdown',
    '- 列表项',
    '**代码块内不拆**',
    '压测核对。---**1. keep**',
    '---',
    '句尾。[打开 DSH 会话](http://10.37.242.122:3096/?session=s3)',
    '```',
    '',
    '```bash',
    'echo ok',
    '# comment',
    '### heading inside code block',
    '```',
    '',
    '~~~yaml',
    '---',
    'key: val',
    '~~~',
  ].join('\n')
  const protectedOut = normalizeMarkdownForFeishuCard(protectedInput)
  assert.equal(protectedOut, protectedInput)
  assert.equal(normalizeMarkdownForFeishuCard(listOut), listOut)
  assert.equal(normalizeMarkdownForFeishuCard(hrOut), hrOut)
  assert.equal(normalizeMarkdownForFeishuCard(headingOut), headingOut)
})

test('6. Dynamic route-chat forwards chatLabel, isolates [系统感知], polishes links, normalizes card markdown, and appends unified footer link', async () => {
  const mock = await startMockDshWeb()
  const tmpDir = mkdtempSync(join(tmpdir(), 'bmx-e2e-test-'))
  const logPath = join(tmpDir, 'dsh-web.out.log')
  writeFileSync(logPath, `Server listening at ${mock.baseUrl}/?token=tok-v1\n`)

  const proxy = spawnProxyHarness({
    DSH_WEB_URL: mock.baseUrl,
    DSH_WEB_LOG: logPath,
    BOTMUX_CHAT_ID: 'oc_proj_1',
    BOTMUX_CHAT_TYPE: 'group',
    BOTMUX_CHAT_NAME: '234234',
    BOTMUX_LARK_APP_ID: 'cli_test_bot',
  })

  try {
    const init = await proxy.rpc('initialize', { cwd: tmpDir })
    assert.equal(init.serverInfo.name, 'dsh-web-proxy')

    // Turn 1: 路由到 dsh-assist-1
    const p1 = await proxy.rpc('session/prompt', {
      sessionId: 'session-bmx-1',
      contentBlocks: [{ type: 'text', text: '<sender name="李洋" email="liyang.112@bytedance.com" /><user_message>现在进度怎样？</user_message>' }],
    })
    assert.equal(mock.routeChatCalls.length, 1)
    assert.equal(mock.routeChatCalls[0].chatLabel, '234234')
    assert.equal(mock.promptCalls[0].sessionId, 'dsh-assist-1')
    assert.equal(mock.promptCalls[0].sender, 'liyang.112')
    assert.ok(mock.promptCalls[0].content[0].text.includes('chat=oc_proj_1 | bot=cli_test_bot'))

    // 模拟宿主 [系统感知]（requestId = proj-sup-xxx）在同会话里抢先跑了一轮 -> 必须被完全屏蔽不发到飞书！
    mock.pushEvent('dsh-assist-1', {
      type: 'user/message',
      data: { id: 'msg-sup-1', source: { kind: 'user', rpcId: 'proj-sup-999' } },
    })
    mock.pushEvent('dsh-assist-1', {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '内部静默消化，绝不能发给飞书' }] } },
    })
    mock.pushEvent('dsh-assist-1', { type: 'turn/end', data: { reason: { kind: 'completed' } } })

    // 接着才轮到飞书本轮（requestId = p1.messageId）
    mock.pushEvent('dsh-assist-1', {
      type: 'agent/inbox/spliced',
      data: { inserted: [{ id: 'dsh-m1', rpcId: p1.messageId }] },
    })
    mock.pushEvent('dsh-assist-1', {
      type: 'user/message',
      data: { id: 'dsh-m1', source: { kind: 'user', rpcId: p1.messageId } },
    })
    mock.pushEvent('dsh-assist-1', {
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [{
            type: 'text',
            text: `压测已跑完第一轮，详见 ${mock.baseUrl}/?group=custom%3A102&session=work-1 和 [查看报告](${mock.baseUrl}/?group=custom%3A102&session=work-2)。`,
          }],
        },
      },
    })
    mock.pushEvent('dsh-assist-1', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    mock.pushState('dsh-assist-1', { running: false })

    await proxy.waitForNotification((n) => n.method === 'session.status' && n.params.status === 'idle')

    const assistantTexts = proxy.notifications
      .filter((n) => n.method === 'session.event' && n.params.event?.type === 'assistant/message')
      .map((n) => n.params.event.data.message.content[0].text)

    // 严格隔离：绝不能包含内部静默消化文本
    assert.ok(assistantTexts.every((t) => !t.includes('内部静默消化')))
    const finalReply = assistantTexts[assistantTexts.length - 1]
    assert.ok(finalReply.includes('压测已跑完第一轮'))
    assert.ok(finalReply.includes(`[打开 DSH 会话](${mock.baseUrl}/?group=custom%3A102&session=work-1)`))
    assert.ok(finalReply.includes(`[查看报告](${mock.baseUrl}/?group=custom%3A102&session=work-2)`))
    assert.ok(finalReply.endsWith(`[打开 DSH 会话](${mock.baseUrl}/?template=modellaunch&group=custom%3A102&session=dsh-assist-1)`))
    assert.ok(!finalReply.includes('[打开项目助理对话]'))
    assert.ok(!finalReply.includes('---'))

    // Turn 2: 模拟用户在网页端点击 `+ 新建会话`，宿主 route-chat 下一秒返回 dsh-assist-2
    mock.setActiveRoutedSession('dsh-assist-2')
    const p2 = await proxy.rpc('session/prompt', {
      sessionId: 'session-bmx-1',
      contentBlocks: [{ type: 'text', text: '新会话测试' }],
    })
    assert.equal(mock.routeChatCalls.length, 2)
    assert.equal(mock.promptCalls[1].sessionId, 'dsh-assist-2')

    mock.pushEvent('dsh-assist-2', {
      type: 'agent/inbox/spliced',
      data: { inserted: [{ id: 'dsh-m2', rpcId: p2.messageId }] },
    })
    mock.pushEvent('dsh-assist-2', {
      type: 'user/message',
      data: { id: 'dsh-m2', source: { kind: 'user', rpcId: p2.messageId } },
    })
    mock.pushEvent('dsh-assist-2', {
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '- 已无缝切换到新会话。\n**后续说明**\n直接说一声即可。' }],
        },
      },
    })
    mock.pushEvent('dsh-assist-2', { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    mock.pushState('dsh-assist-2', { running: false })

    // 等待第 2 次 idle
    const start = Date.now()
    while (proxy.notifications.filter((n) => n.method === 'session.status' && n.params.status === 'idle').length < 2) {
      if (Date.now() - start > 3000) throw new Error('timeout waiting for turn 2 idle')
      await new Promise((r) => setTimeout(r, 20))
    }

    const turn2Replies = proxy.notifications
      .filter((n) => n.method === 'session.event' && n.params.event?.type === 'assistant/message')
      .map((n) => n.params.event.data.message.content[0].text)
    const turn2Final = turn2Replies[turn2Replies.length - 1]
    assert.ok(turn2Final.includes('- 已无缝切换到新会话。\n\n**后续说明**'))
    assert.ok(
      turn2Final.endsWith(`直接说一声即可。\n\n[打开 DSH 会话](${mock.baseUrl}/?template=modellaunch&group=custom%3A102&session=dsh-assist-2)`),
    )

    // 闲置挂起退出绝不触发 session/cancel
    await proxy.rpc('shutdown', {})
    assert.equal(mock.cancelCalls.length, 0)
  } finally {
    await proxy.close()
    await mock.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('7. Aborting while active turn is running propagates session/cancel', async () => {
  const mock = await startMockDshWeb()
  const tmpDir = mkdtempSync(join(tmpdir(), 'bmx-cancel-test-'))
  const logPath = join(tmpDir, 'dsh-web.out.log')
  writeFileSync(logPath, `Server listening at ${mock.baseUrl}/?token=tok-v1\n`)

  const proxy = spawnProxyHarness({
    DSH_WEB_URL: mock.baseUrl,
    DSH_WEB_LOG: logPath,
    BOTMUX_CHAT_ID: 'oc_proj_1',
  })
  try {
    await proxy.rpc('initialize', { cwd: tmpDir })
    await proxy.rpc('session/prompt', {
      sessionId: 'session-bmx-cancel',
      contentBlocks: [{ type: 'text', text: '跑个长任务' }],
    })
    await proxy.rpc('shutdown', {})
    assert.deepEqual(mock.cancelCalls, ['dsh-assist-1'])
  } finally {
    await proxy.close()
    await mock.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
