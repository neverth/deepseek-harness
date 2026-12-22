/**
 * 极薄无状态飞书通道哑水管：stdio JSON-RPC 2.0 <-> dsh-web 动态路由 + /api/remote.mux WS。
 *
 * 脑子与记忆完全留在 DSH 宿主层；本代理不存 sessions.json / routes.json / baselines，
 * 不维护斜杠命令，也不拼接私有 Prompt：
 * - 每轮收到 `session/prompt` 时动态请求 `POST /api/personal/project/route-chat` 获取当前最新未归档会话；
 * - 清洗 Botmux XML 外壳、展开引用消息、在末尾附一行干净 `[飞书元信息: ...]`；
 * - 严格按 `requestId` 隔离网页并发与宿主 `[系统感知]` 轮次，绝不串台刷屏；
 * - 回复末行附干净一行直达链接（无多余分割线）。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DshWebClient } from './dsh-client.mjs'

const execFileAsync = promisify(execFile)

const SERVER_INFO = { name: 'dsh-web-proxy', version: '0.2.0' }
const DEFAULT_PROVIDER = 'ark-bytedance-neon'
const DEFAULT_MODEL = 'ep-20261123174628-rjgfv'

/** 生成满足 botmux `--dump-config` 校验器的最小合法 YAML 列表（不含密钥）。 */
export function buildDumpConfigYaml(opts = {}) {
  const dshHome = opts.dshHome ?? process.env.DSH_HOME?.trim() ?? join(homedir(), '.dsh')
  let provider = process.env.DSH_PROXY_DEFAULT_PROVIDER?.trim() || DEFAULT_PROVIDER
  let model = process.env.DSH_PROXY_DEFAULT_MODEL?.trim() || DEFAULT_MODEL
  const modelIds = new Set([model])

  const patchPath = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
  if (existsSync(patchPath)) {
    try {
      const raw = readFileSync(patchPath, 'utf8')
      const admMatch = raw.match(/-\s+id:\s*agent-default-model[\s\S]*?config:\s*\n([\s\S]*?)(?:\n-\s+id:|\s*$)/)
      if (admMatch) {
        const pMatch = admMatch[1].match(/^\s+provider:\s*["']?([^\s"']+)["']?/m)
        const mMatch = admMatch[1].match(/^\s+model:\s*["']?([^\s"']+)["']?/m)
        if (pMatch) provider = pMatch[1]
        if (mMatch) model = mMatch[1]
      }
      modelIds.add(model)
      for (const m of raw.matchAll(/^\s+-\s+id:\s*["']?([^\s"']+)["']?/gm)) {
        if (m[1]) modelIds.add(m[1])
      }
    } catch {}
  }

  const modelsYaml = [...modelIds].map((id) => `          - id: ${JSON.stringify(id)}`).join('\n')
  return [
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(model)}`,
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    `      ${provider}:`,
    '        models:',
    modelsYaml,
    '',
  ].join('\n')
}

export function stripBotmuxSessionPrefix(botmuxSessionId) {
  const s = String(botmuxSessionId ?? '').trim()
  return s.startsWith('session-') ? s.slice('session-'.length) : s
}

/** 优先用 `botmux quoted` 展开引用消息（含附件），失败降级 `lark-cli im +messages-mget`。 */
export async function resolveQuotedMessageViaLarkCli(msgId, rawBotmuxSid) {
  if (!msgId || !/^om_[A-Za-z0-9_]+$/.test(msgId)) return null

  if (rawBotmuxSid) {
    try {
      const { stdout } = await execFileAsync(
        'botmux',
        ['quoted', msgId, '--session-id', rawBotmuxSid],
        { timeout: 6000, maxBuffer: 2 * 1024 * 1024 },
      )
      const idx = stdout.indexOf('{')
      if (idx >= 0) {
        const parsed = JSON.parse(stdout.slice(idx))
        const content = String(parsed?.content ?? '').trim()
        const resources = Array.isArray(parsed?.resources)
          ? parsed.resources.map((r) => (typeof r === 'string' ? r : (r?.localPath || r?.path || r?.fileName || ''))).filter(Boolean)
          : []
        if (content || resources.length > 0) {
          return {
            sender: parsed.senderName || parsed.senderId || '群成员',
            time: '',
            content: content || '(仅附件消息)',
            resources,
          }
        }
      }
    } catch {}
  }

  for (const identity of ['user', 'bot']) {
    try {
      const { stdout } = await execFileAsync(
        'lark-cli',
        ['im', '+messages-mget', '--as', identity, '--message-ids', msgId],
        { timeout: 6000, maxBuffer: 1024 * 1024 },
      )
      const idx = stdout.indexOf('{')
      if (idx < 0) continue
      const msg = JSON.parse(stdout.slice(idx))?.data?.messages?.[0]
      if (!msg?.content) continue
      return {
        sender: msg.sender?.name || msg.sender?.id || '群成员',
        time: msg.create_time || '',
        content: String(msg.content).trim(),
        resources: [],
      }
    } catch {}
  }
  return null
}

function readXmlAttr(tag, attr) {
  const m = tag.match(new RegExp(`\\b${attr}\\s*=\\s*["']([^"']+)["']`, 'i'))
  return m ? m[1].trim() : ''
}

function parseSenderFromXml(rawText) {
  const senderTag = String(rawText ?? '').match(/<sender\b[^>]*\/?>/i)?.[0]
  if (!senderTag) return null
  const name = readXmlAttr(senderTag, 'name')
  const email = readXmlAttr(senderTag, 'email')
  const prefix = email ? email.split('@', 1)[0].trim() : ''
  const openId = readXmlAttr(senderTag, 'open_id')
  const senderId = prefix || (name && /^[a-zA-Z0-9._-]+$/.test(name) ? name : '')
  return { name, email, prefix, openId, senderId: senderId || undefined }
}

/** 清洗 Botmux XML 外壳、展开引用消息并附一行紧凑 `[飞书元信息: ...]`。 */
export async function cleanPromptForDshWeb(rawText, opts = {}) {
  const resolveQuoted = opts.resolveQuoted ?? resolveQuotedMessageViaLarkCli
  const rawBotmuxSid = stripBotmuxSessionPrefix(opts.botmuxSessionId)
  let text = String(rawText ?? '')
  const metaPieces = []

  const parsedSender = parseSenderFromXml(text)
  if (parsedSender) {
    const detail = [parsedSender.prefix, parsedSender.openId].filter(Boolean).join('/')
    const label = parsedSender.name && detail
      ? `${parsedSender.name}(${detail})`
      : (parsedSender.name || detail)
    if (label) metaPieces.push(`发信人=${label}`)
  }

  let locPlacement = ''
  let locRootId = ''
  const locTag = text.match(/<message_location\b[^>]*\/?>/i)?.[0]
  if (locTag) {
    const mid = readXmlAttr(locTag, 'message_id')
    locPlacement = readXmlAttr(locTag, 'placement')
    locRootId = readXmlAttr(locTag, 'root_message_id')
    if (mid) metaPieces.push(`msg=${mid}`)
    if (locPlacement) metaPieces.push(locRootId ? `thread=${locRootId}(${locPlacement})` : `位置=${locPlacement}`)
  }

  const mentionsBlock = text.match(/<mentions>([\s\S]*?)<\/mentions>/i)?.[1]
  if (mentionsBlock) {
    const items = []
    for (const m of mentionsBlock.matchAll(/<mention\b[^>]*\/?>/gi)) {
      const mName = readXmlAttr(m[0], 'name')
      const mId = readXmlAttr(m[0], 'open_id') || readXmlAttr(m[0], 'id')
      if (mName || mId) items.push(mName && mId ? `@${mName}(${mId})` : `@${mName || mId}`)
    }
    if (items.length > 0) metaPieces.push(`提及=${items.join(',')}`)
  }

  const chatId = String(opts.chatId ?? '').trim()
  const larkAppId = String(opts.larkAppId ?? '').trim()
  if (chatId) metaPieces.push(`chat=${chatId}`)
  if (larkAppId) metaPieces.push(`bot=${larkAppId}`)
  if (rawBotmuxSid) metaPieces.push(`botmux_sid=${rawBotmuxSid}`)

  text = text
    .replace(/<botmux_identity>[\s\S]*?<\/botmux_identity>\s*/gi, '')
    .replace(/<botmux_reminder>[\s\S]*?<\/botmux_reminder>\s*/gi, '')
    .replace(/<message_location\b[^>]*\/?>\s*/gi, '')
    .replace(/<sender\b[^>]*\/?>\s*/gi, '')
    .replace(/<mentions>[\s\S]*?<\/mentions>\s*/gi, '')

  const attachmentPaths = []
  text = text.replace(/<(?:attachments|resources|media)>([\s\S]*?)<\/(?:attachments|resources|media)>\s*/gi, (_, inner) => {
    const pathMatches = inner.matchAll(/(?:path|file|src)\s*=\s*["']([^"']+)["']|(\/[^\s"'<>]+\.(?:png|jpg|jpeg|webp|gif|pdf|txt|log|json|md|csv))/gi)
    for (const m of pathMatches) {
      const p = (m[1] || m[2] || '').trim()
      if (p && !attachmentPaths.includes(p)) attachmentPaths.push(p)
    }
    return ''
  })

  const userMsgMatch = text.match(/<user_message(?:\s[^>]*)?>([\s\S]*?)<\/user_message>/i)
  if (userMsgMatch) {
    const outside = text.replace(/<user_message(?:\s[^>]*)?>[\s\S]*?<\/user_message>/i, '').trim()
    const inner = userMsgMatch[1].trim().replace(/^(?:@\S+\s+)+/, '').trim()
    text = outside ? `${inner}\n\n${outside}` : inner
  } else {
    text = text.trim()
  }

  const quotePattern = /\[用户引用了消息[^\]]*?\b(?:botmux\s+quoted\s+)?(om_[A-Za-z0-9_]+)[^\]]*\]/g
  for (const m of [...text.matchAll(quotePattern)]) {
    const quotedId = m[1]
    // 飞书话题内回复时 Botmux 会把根消息塞成引用占位符；此场景不展开根消息。
    if (locPlacement === 'thread' && locRootId && quotedId === locRootId) {
      text = text.replace(m[0], '')
      continue
    }
    const quoted = await resolveQuoted(quotedId, rawBotmuxSid).catch(() => null)
    const replacement = quoted
      ? `> 引用消息（${quoted.time ? `${quoted.sender}，${quoted.time}` : quoted.sender}）：${quoted.content.replace(/\r?\n/g, '\n> ')}${quoted.resources?.length ? `\n> 引用附件：${quoted.resources.join(', ')}` : ''}\n`
      : `> 引用消息 ${quotedId}（暂未自动展开）\n`
    text = text.replace(m[0], replacement)
  }

  // 处理完引用占位符后，跳过开头的 `> ` 引用块行，对用户正文首行再清理一次残留 `@bot`。
  const bodyLines = text.split('\n')
  let firstBodyIdx = 0
  while (firstBodyIdx < bodyLines.length && bodyLines[firstBodyIdx].startsWith('> ')) firstBodyIdx++
  while (firstBodyIdx < bodyLines.length && bodyLines[firstBodyIdx].trim() === '') firstBodyIdx++
  if (firstBodyIdx < bodyLines.length) {
    bodyLines[firstBodyIdx] = bodyLines[firstBodyIdx].trimStart().replace(/^(?:@\S+\s+)+/, '').trimStart()
  }
  text = bodyLines.join('\n').trim()

  if (attachmentPaths.length > 0) {
    const lines = attachmentPaths.map((p, idx) => `[附件 ${idx + 1}: ${p}]`).join('\n')
    text = text ? `${text}\n\n${lines}` : lines
  }
  if (metaPieces.length > 0) {
    const metaLine = `[飞书元信息: ${metaPieces.join(' | ')}]`
    text = text ? `${text}\n\n${metaLine}` : metaLine
  }
  return text.trim()
}

/**
 * 轻量出口链接规整：跳过围栏代码块与行内反引号，将同源 `baseUrl` 的
 * `[https?://...](https?://...)` 与裸 `https?://...` 改写为 `[打开 DSH 会话](url)`，
 * 已有可读标题的 Markdown 链接保持不变。
 */
export function polishDshLinks(text, baseUrl) {
  const raw = String(text ?? '')
  if (!raw || !baseUrl) return raw
  let origin
  try {
    origin = new URL(baseUrl).origin
  } catch {
    return raw
  }
  const escapedOrigin = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const urlTail = `(?:[/?#][^\\s<>()\\[\\]"'\\u3000-\\u303F\\uFF00-\\uFFEF]*|(?=$|[\\s<>()\\[\\]"'.,;:!?\\u3000-\\u303F\\uFF00-\\uFFEF]))`
  const linkRe = new RegExp(
    `\\[([^\\]]+)\\]\\(<?(${escapedOrigin}(?:[/?#][^\\s)>]*)?)>?\\)|(${escapedOrigin}${urlTail})`,
    'g',
  )
  const codeSplitRe = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`+[^`\n]*`+)/g

  return raw
    .split(codeSplitRe)
    .map((segment, idx) => {
      if (idx % 2 === 1 || !segment) return segment
      return segment.replace(linkRe, (full, mdLabel, mdUrl, bareUrl) => {
        if (mdUrl) {
          return /^https?:\/\/\S+$/i.test(mdLabel.trim())
            ? `[打开 DSH 会话](${mdUrl})`
            : full
        }
        const trimmed = bareUrl.replace(/[.,;:!?]+$/, '')
        const trailing = bareUrl.slice(trimmed.length)
        return `[打开 DSH 会话](${trimmed})${trailing}`
      })
    })
    .join('')
}

function isMarkdownTableLine(line) {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  return trimmed.startsWith('|') || trimmed.endsWith('|') || /^[\s|:-]+$/.test(trimmed)
}

/** 拆开行内误粘的 `---` 分割线（跳过行内反引号、URL 与表格行）。 */
function splitInlineHorizontalRules(line) {
  if (!line || !line.includes('---') || isMarkdownTableLine(line)) return [line]
  if (/^[ \t]*-{3,}[ \t]*$/.test(line)) return ['---']

  const protectedSpans = []
  const masked = line.replace(/`+[^`\n]*`+|https?:\/\/[^\s)>]+/g, (m) => {
    const idx = protectedSpans.push(m) - 1
    return `\uE000SPAN_${idx}\uE000`
  })
  const restore = (s) => s.replace(/\uE000SPAN_(\d+)\uE000/g, (_, idx) => protectedSpans[Number(idx)])

  if (!masked.includes('---')) return [line]

  // 1) 行首粘连：`---**1. ...**` / `--- 下一段` / `---标题`
  const leading = masked.match(/^[ \t]*-{3,}(?:[ \t]+|(?=[*#[（【「\u4e00-\u9fff0-9]))(.+)$/)
  if (leading) {
    const rest = restore(leading[1]).trim()
    return rest ? ['---', ...splitInlineHorizontalRules(rest)] : ['---']
  }

  // 2) 标点后粘连：`压测核对。---**1. ...**` / `压测核对。---`
  const afterPunct = masked.match(/^(.*?[。！？；.!?;）】」』])[ \t]*-{3,}(?:[ \t]*(.*))?$/)
  if (afterPunct) {
    const before = restore(afterPunct[1]).trimEnd()
    const after = restore(afterPunct[2] ?? '').trim()
    const out = []
    if (before) out.push(before)
    out.push('---')
    if (after) out.push(...splitInlineHorizontalRules(after))
    return out
  }

  // 3) 行尾空白后粘连：`压测核对 ---`
  const trailing = masked.match(/^(.*\S)[ \t]+-{3,}[ \t]*$/)
  if (trailing) {
    return [restore(trailing[1]).trimEnd(), '---']
  }

  // 4) 正文后紧跟 `---**...**`：`压测核对---**1. ...**`
  const beforeBold = masked.match(/^(.*\S)[ \t]*-{3,}[ \t]*(\*\*.*)$/)
  if (beforeBold) {
    return [restore(beforeBold[1]).trimEnd(), '---', ...splitInlineHorizontalRules(restore(beforeBold[2]).trim())]
  }

  return [line]
}

/**
 * 飞书卡片 Markdown 轻量排版规范化（无副作用、幂等、严格跳过围栏代码块）：
 * - `---` 分割线拆成独立段落并补齐前后空行（`\n\n---\n\n`）；
 * - 列表项块（`- ` / `* ` / `+ ` / `1. `）结束后紧跟非列表正文时补足空行（`\n\n`）；
 * - 独立标题 / 加粗小标题 / 底部 `[打开 DSH 会话](url)` 与前文之间补足空行，避免飞书卡片折叠粘连。
 */
export function normalizeMarkdownForFeishuCard(text) {
  const raw = String(text ?? '')
  if (!raw) return raw

  const rawLines = raw.replace(/\r\n/g, '\n').split('\n')
  const out = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let inListBlock = false
  let prevWasHr = false

  const ensureBlankBefore = () => {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('')
  }

  let lastNonEmptyIdx = rawLines.length - 1
  while (lastNonEmptyIdx >= 0 && rawLines[lastNonEmptyIdx].trim() === '') lastNonEmptyIdx--

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]

    if (inFence) {
      out.push(line)
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/)
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }

    const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})/)
    if (openMatch) {
      if (prevWasHr || inListBlock) {
        ensureBlankBefore()
        inListBlock = false
        prevWasHr = false
      }
      out.push(line)
      inFence = true
      fenceChar = openMatch[1][0]
      fenceLen = openMatch[1].length
      continue
    }

    let expanded = splitInlineHorizontalRules(line)
    if (i === lastNonEmptyIdx && expanded.length > 0) {
      const tail = expanded[expanded.length - 1]
      const gluedFooter = tail.match(/^(.*?[。！？；.!?;）】」』])[ \t]*(\[打开 DSH 会话\]\(https?:\/\/[^\s)]+\))[ \t]*$/)
      if (gluedFooter) {
        expanded = [...expanded.slice(0, -1), gluedFooter[1].trimEnd(), gluedFooter[2]]
      }
    }

    for (const seg of expanded) {
      if (seg.trim() === '') {
        inListBlock = false
        prevWasHr = false
        if (out.length > 0 && out[out.length - 1] !== '') out.push('')
        continue
      }

      if (/^[ \t]*-{3,}[ \t]*$/.test(seg)) {
        inListBlock = false
        ensureBlankBefore()
        out.push('---')
        prevWasHr = true
        continue
      }

      const isListItem = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/.test(seg)
      if (isListItem) {
        if (prevWasHr || (!inListBlock && out.length > 0 && out[out.length - 1] !== '')) {
          ensureBlankBefore()
        }
        out.push(seg)
        inListBlock = true
        prevWasHr = false
        continue
      }

      const isHeading = /^[ \t]*#{1,6}\s+\S/.test(seg)
      const isIndentedContinuation = /^(?: {2,}|\t)\S/.test(seg)
      if (inListBlock && isIndentedContinuation && !isHeading) {
        out.push(seg)
        continue
      }

      const isStandaloneBold = /^[ \t]*\*\*[^*\n]+\*\*[：:]?[ \t]*$/.test(seg)
      const isFooterLink = /^[ \t]*\[打开 DSH 会话\]\(https?:\/\/[^\s)]+\)[ \t]*$/.test(seg)

      if (prevWasHr || inListBlock || isHeading || isStandaloneBold || isFooterLink) {
        ensureBlankBefore()
      }

      out.push(seg)
      inListBlock = false
      prevWasHr = false
    }
  }

  while (!inFence && out.length > 0 && out[out.length - 1] === '') out.pop()
  return out.join('\n')
}

function formatAssistantTextForFeishu(text, baseUrl) {
  return normalizeMarkdownForFeishuCard(polishDshLinks(text, baseUrl))
}

function normalizeEventForBotmux(event) {
  if (event?.type === 'tool/call' && event.data && typeof event.data === 'object') {
    const args = event.data.arguments
    if (args !== undefined && typeof args !== 'string') {
      return { ...event, data: { ...event.data, arguments: JSON.stringify(args) } }
    }
  }
  return event
}

export class DshWebProxyServer {
  constructor(options = {}) {
    this.env = options.env ?? process.env
    this.resolveQuoted = options.resolveQuoted
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.logger = options.logger ?? ((msg) => process.stderr.write(`${msg}\n`))
    this.client = options.client ?? new DshWebClient({
      baseUrl: this.env.DSH_WEB_URL,
      logPath: this.env.DSH_WEB_LOG,
      cookie: this.env.DSH_WEB_AUTH_COOKIE,
      authUrl: this.env.DSH_WEB_AUTH_URL,
      logger: this.logger,
    })

    this.defaultCwd = resolve(this.env.DSH_CWD || process.cwd())
    this.requestedProvider = null
    this.requestedModel = null
    this.shuttingDown = false
    this.lineBuffer = ''

    this.mux = null
    this.subscribedDshSessionId = null
    this.subscribedBotmuxSessionId = null
    this.unsubscribers = []
    this.eventReadyPromise = null
    this.resolveEventReady = null
    this.activeTurn = null
  }

  start() {
    this.input.setEncoding('utf8')
    this.input.on('data', (chunk) => this.onData(String(chunk)))
    this.input.on('end', () => { void this.shutdownAndCleanup(false) })
    this.input.resume()
  }

  writeJson(obj) {
    if (!this.output.destroyed) this.output.write(`${JSON.stringify(obj)}\n`)
  }

  sendResult(id, result) {
    this.writeJson({ jsonrpc: '2.0', id, result })
  }

  sendError(id, code, message, data) {
    this.writeJson({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } })
  }

  notify(method, params) {
    this.writeJson({ jsonrpc: '2.0', method, params })
  }

  onData(chunk) {
    this.lineBuffer += chunk
    let idx
    while ((idx = this.lineBuffer.indexOf('\n')) >= 0) {
      const line = this.lineBuffer.slice(0, idx).trim()
      this.lineBuffer = this.lineBuffer.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg && typeof msg.method === 'string') void this.handleRequest(msg)
    }
  }

  async handleRequest(msg) {
    const { id, method, params } = msg
    try {
      let result
      switch (method) {
        case 'initialize': result = await this.handleInitialize(params ?? {}); break
        case 'session/resume': result = await this.handleSessionResume(params ?? {}); break
        case 'session/working-directory/get': result = { cwd: this.defaultCwd }; break
        case 'session/working-directory/set':
          if (typeof params?.path === 'string' && params.path.trim()) this.defaultCwd = resolve(params.path.trim())
          result = { cwd: this.defaultCwd }
          break
        case 'session/prompt': result = await this.handleSessionPrompt(params ?? {}); break
        case 'shutdown': result = await this.handleShutdown(); break
        default:
          if (id !== undefined) this.sendError(id, -32601, `Method not found: ${method}`)
          return
      }
      if (id !== undefined) this.sendResult(id, result)
    } catch (error) {
      const code = typeof error?.jsonRpcCode === 'number' ? error.jsonRpcCode : -32603
      if (id !== undefined) this.sendError(id, code, error instanceof Error ? error.message : String(error))
    }
  }

  async handleInitialize(params) {
    if (typeof params.cwd === 'string' && params.cwd.trim()) this.defaultCwd = resolve(params.cwd.trim())
    if (typeof params.provider === 'string' && params.provider.trim()) this.requestedProvider = params.provider.trim()
    if (typeof params.model === 'string' && params.model.trim()) this.requestedModel = params.model.trim()
    await this.client.ensureCookie(false).catch(() => {})
    return {
      serverInfo: SERVER_INFO,
      capabilities: { sessionResume: true, workingDirectory: true },
    }
  }

  /** 无状态路由：每次由宿主动态给出最新未归档会话，直接确认后端可达即可续接。 */
  async handleSessionResume(params) {
    const botmuxSessionId = String(params.sessionId ?? '').trim()
    if (!botmuxSessionId) {
      const err = new Error('sessionId is required')
      err.jsonRpcCode = -32602
      throw err
    }
    await this.routeCurrentChat(botmuxSessionId)
    return { sessionId: botmuxSessionId, resumed: true }
  }

  routeCurrentChat(botmuxSessionId, sender) {
    const chatLabel = this.env.BOTMUX_CHAT_NAME?.trim() || undefined
    return this.client.routeChat({
      chatId: this.env.BOTMUX_CHAT_ID?.trim() || undefined,
      chatType: this.env.BOTMUX_CHAT_TYPE?.trim() || undefined,
      ...(chatLabel ? { chatLabel } : {}),
      larkAppId: this.env.BOTMUX_LARK_APP_ID?.trim() || undefined,
      botmuxSessionId,
      cwd: this.defaultCwd,
      ...(sender ? { sender } : {}),
    })
  }

  extractPromptText(params) {
    if (Array.isArray(params.contentBlocks)) {
      return params.contentBlocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
    }
    return typeof params.text === 'string' ? params.text : ''
  }

  async syncRequestedModelIfNeeded(dshSessionId) {
    if (!this.requestedProvider || !this.requestedModel) return
    try {
      const proj = await this.client.getSessionProjections(dshSessionId)
      const current = proj?.values?.modelSelection?.next ?? proj?.values?.modelSelection?.lastUsed
      if (current?.provider === this.requestedProvider && current?.model === this.requestedModel) return
      await this.client.selectModel({
        sessionId: dshSessionId,
        provider: this.requestedProvider,
        model: this.requestedModel,
      })
    } catch {}
  }

  async ensureSubscribed(botmuxSessionId, dshSessionId) {
    if (this.subscribedDshSessionId === dshSessionId && this.subscribedBotmuxSessionId === botmuxSessionId && this.mux) {
      if (this.eventReadyPromise) await this.eventReadyPromise
      return
    }
    this.teardownSubscriptions()
    this.mux = this.client.createStreamMux()
    this.subscribedDshSessionId = dshSessionId
    this.subscribedBotmuxSessionId = botmuxSessionId

    let readyResolved = false
    this.eventReadyPromise = new Promise((resolveReady) => {
      this.resolveEventReady = () => {
        if (readyResolved) return
        readyResolved = true
        resolveReady()
      }
    })

    const unsubEvent = await this.mux.subscribe(
      'session/observeEvent',
      { request: { address: { kind: 'session', sessionId: dshSessionId } } },
      {
        onItem: (frame) => this.handleObservedEventFrame(frame),
        onError: () => this.resolveEventReady?.(),
      },
    )
    const unsubState = await this.mux.subscribe(
      'session/observeState',
      { request: { sessionId: dshSessionId } },
      { onItem: (state) => this.handleObservedStateFrame(state) },
    )
    this.unsubscribers = [unsubEvent, unsubState]
    await Promise.race([this.eventReadyPromise, new Promise((r) => setTimeout(r, 5000))])
  }

  teardownSubscriptions() {
    for (const unsub of this.unsubscribers) {
      try { unsub() } catch {}
    }
    this.unsubscribers = []
    try { this.mux?.close() } catch {}
    this.mux = null
    this.subscribedDshSessionId = null
    this.subscribedBotmuxSessionId = null
    this.eventReadyPromise = null
    this.resolveEventReady = null
  }

  async handleSessionPrompt(params) {
    const botmuxSessionId = String(params.sessionId ?? '').trim()
    if (!botmuxSessionId) {
      const err = new Error('sessionId is required')
      err.jsonRpcCode = -32602
      throw err
    }
    const rawText = this.extractPromptText(params)
    const sender = parseSenderFromXml(rawText)?.senderId || this.env.DSH_PROXY_DEFAULT_SENDER?.trim() || undefined

    // 1) 每轮动态向宿主路由：网页点 `+ 新建会话` 下一秒即可自动生效
    const route = await this.routeCurrentChat(botmuxSessionId, sender)
    const dshSessionId = route.dshSessionId
    if (!dshSessionId) throw new Error('dsh-web route-chat returned empty dshSessionId')

    if (route.isNew) await this.syncRequestedModelIfNeeded(dshSessionId)
    await this.ensureSubscribed(botmuxSessionId, dshSessionId)

    // 2) 清洗 XML、展开引用、附单行 `[飞书元信息: ...]`
    let finalPrompt = await cleanPromptForDshWeb(rawText, {
      botmuxSessionId,
      chatId: this.env.BOTMUX_CHAT_ID?.trim(),
      larkAppId: this.env.BOTMUX_LARK_APP_ID?.trim(),
      resolveQuoted: this.resolveQuoted,
    })
    if (!finalPrompt) finalPrompt = rawText.trim()

    // 3) 带唯一 requestId 入队，严格隔离网页并发与宿主 `[系统感知]` 轮次
    const requestId = `bmx-${randomUUID()}`
    if (this.activeTurn?.finishTimer) clearTimeout(this.activeTurn.finishTimer)
    this.activeTurn = {
      requestId,
      botmuxSessionId,
      dshSessionId,
      groupId: route.groupId ?? null,
      webUrl: route.webUrl || this.client.sessionWebUrl(dshSessionId, route.groupId ?? undefined),
      phase: 'WAITING_SPLICE',
      dshMsgId: null,
      sawTurnEnd: false,
      finishTimer: null,
      lastAssistantText: '',
    }

    const promptReq = {
      requestId,
      sessionId: dshSessionId,
      mode: 'queue',
      content: [{ type: 'text', text: finalPrompt }],
      clientTimeZone: 'Asia/Shanghai',
      ...(sender ? { sender } : {}),
    }

    try {
      await this.client.promptSession(promptReq)
    } catch (error) {
      this.activeTurn = null
      throw error
    }
    return { messageId: requestId }
  }

  handleObservedEventFrame(frame) {
    if (!frame || typeof frame !== 'object') return
    if (frame.type === 'ready') {
      this.resolveEventReady?.()
      return
    }
    if (frame.type !== 'event' || !frame.event) return

    const turn = this.activeTurn
    if (!turn) return
    const ev = frame.event
    const type = ev.type

    if (type === 'agent/inbox/spliced' && turn.phase === 'WAITING_SPLICE') {
      const inserted = Array.isArray(ev.data?.inserted) ? ev.data.inserted : []
      const matched = inserted.find((item) => item && (
        item.rpcId === turn.requestId || item.source?.rpcId === turn.requestId || item.id === turn.requestId
      ))
      if (matched) {
        turn.dshMsgId = matched.id ?? turn.requestId
        turn.phase = 'QUEUED'
        this.notify('session.event', {
          sessionId: turn.botmuxSessionId,
          event: { ...ev, data: { ...ev.data, inserted: [{ ...matched, id: turn.requestId }] } },
        })
      }
      return
    }

    if (type === 'user/message' && (turn.phase === 'QUEUED' || turn.phase === 'WAITING_SPLICE')) {
      const data = ev.data ?? {}
      const msg = data.message ?? data
      const rpcId = data.source?.rpcId ?? msg.source?.rpcId
      const msgId = data.id ?? msg.id
      if (rpcId === turn.requestId || (turn.dshMsgId && msgId === turn.dshMsgId)) {
        if (turn.phase === 'WAITING_SPLICE') {
          this.notify('session.event', {
            sessionId: turn.botmuxSessionId,
            event: { type: 'agent/inbox/spliced', data: { inserted: [{ id: turn.requestId }] } },
          })
        }
        turn.phase = 'ACTIVE'
      }
      return
    }

    // 非 ACTIVE 轮次（网页并发或宿主 [系统感知]）一律静默屏蔽，绝不误刷飞书。
    if (turn.phase !== 'ACTIVE') return

    if (type === 'tool/call' || type === 'tool/result' || type === 'assistant/message') {
      let outgoing = ev
      if (type === 'assistant/message') {
        const content = ev.data?.message?.content
        if (Array.isArray(content)) {
          const polishedContent = content.map((part) => (
            part?.type === 'text' && typeof part.text === 'string'
              ? { ...part, text: formatAssistantTextForFeishu(part.text, this.client.baseUrl) }
              : part
          ))
          turn.lastAssistantText = polishedContent
            .filter((part) => part?.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('')
          outgoing = {
            ...ev,
            data: { ...ev.data, message: { ...ev.data.message, content: polishedContent } },
          }
        }
      }
      this.notify('session.event', { sessionId: turn.botmuxSessionId, event: normalizeEventForBotmux(outgoing) })
      return
    }

    if (type === 'turn/end') {
      this.notify('session.event', { sessionId: turn.botmuxSessionId, event: ev })
      turn.sawTurnEnd = true
      this.scheduleFinishTurn(turn, 180)
    }
  }

  handleObservedStateFrame(state) {
    const turn = this.activeTurn
    if (!turn || !state || typeof state !== 'object') return
    if (turn.phase === 'ACTIVE' && state.running === false) {
      if (turn.sawTurnEnd) this.finishTurnNow(turn)
      else this.scheduleFinishTurn(turn, 350)
    }
  }

  scheduleFinishTurn(turn, delayMs) {
    if (this.activeTurn !== turn) return
    if (turn.finishTimer) clearTimeout(turn.finishTimer)
    turn.finishTimer = setTimeout(() => this.finishTurnNow(turn), delayMs)
    if (typeof turn.finishTimer.unref === 'function') turn.finishTimer.unref()
  }

  finishTurnNow(turn) {
    if (this.activeTurn !== turn) return
    if (turn.finishTimer) clearTimeout(turn.finishTimer)
    this.activeTurn = null

    const body = formatAssistantTextForFeishu(turn.lastAssistantText ?? '', this.client.baseUrl).trim()
    if (body && turn.webUrl && !body.includes(turn.webUrl)) {
      const footer = `[打开 DSH 会话](${turn.webUrl})`
      const withFooter = normalizeMarkdownForFeishuCard(`${body}\n\n${footer}`)
      this.notify('session.event', {
        sessionId: turn.botmuxSessionId,
        event: {
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: withFooter }],
            },
          },
        },
      })
    }

    this.notify('session.status', { sessionId: turn.botmuxSessionId, status: 'idle' })
  }

  async handleShutdown() {
    await this.shutdownAndCleanup(true)
    return { ok: true }
  }

  /** 运行中被飞书中断时发 session/cancel；闲置挂起退出绝不中断 DSH 后台任务。 */
  async shutdownAndCleanup(fromRpc) {
    if (!this.shuttingDown) {
      this.shuttingDown = true
      const turn = this.activeTurn
      if (turn?.finishTimer) clearTimeout(turn.finishTimer)
      this.activeTurn = null
      if (turn && this.env.DSH_PROXY_CANCEL_ON_ABORT !== '0') {
        await this.client.cancelSession(turn.dshSessionId).catch(() => {})
      }
      this.teardownSubscriptions()
      try { this.input.pause() } catch {}
    }
    if (!fromRpc) setImmediate(() => process.exit(0))
  }
}
