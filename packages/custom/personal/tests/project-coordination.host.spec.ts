/**
 * 路线 A（极简宿主）项目协同全链路单元测试：
 * 1. 单调分组高水位：删掉 `custom:111` 后新建分组（含重启后）绝不复用 `custom:111`；
 * 2. 旧格式 JSON 平滑迁移（`chatChannels`/`bindings`/`p2pAssistantGroupId`/`followups`）并丢弃残留 `workGroupIds` 与 `patrolNotifiedAt`；
 * 3. 新群首次 `route-chat` 自动落持久分组，未绑项目绝不串台、URL 不带 `template=modellaunch`、注入客观坐标与活跃项目清单；
 * 4. `bind`/`unbind`/`label` 直接读写 `modelLaunchStore` 单一真相源，`GET /bindings` 实时派生零冗余存储；
 * 5. 双池 40 条原话流（含 `om_xxx` 去重与弹性互补）+ 同行 AI 结论（≤160 字）+ `refreshContext()` 不清空 + `detectFeishuMentionsBot` + `readSessionDigest`；
 * 6. `ask_user_question` 协作式竞速解锁且 `uiSignal.aborted === true`，`NO_PROVIDER` 自动挂起，`approval` 直通放行；
 * 7. 感知 2 自排除（飞书直连组 & subagent）+ 去抖合并；感知 3 到点提醒一次性触发（重启不重炸）+ 阻塞提问超 10 分钟一次性提醒 + `dryRun` 严格只读。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ActorAvatarCache } from '../src/actor-avatars.ts'
import type { ModelLaunchViewStore } from '../src/model-launch-store.ts'
import { ProjectBindingsStore } from '../src/project-bindings.ts'
import {
  buildSessionWebUrl,
  detectFeishuMentionsBot,
  MAX_ASSISTANT_EXCERPT_CHARS,
  MAX_SINGLE_MESSAGE_CHARS,
  mergeAndDedupeHumanMessages,
  parseDshUserMessageText,
  PROJECT_CONTEXT_NAME,
  ProjectContextService,
  type FeishuChatRawMessage,
  type HumanMessageEntry,
} from '../src/project-context.ts'
import {
  createUniqueCustomGroup,
  ensureGroupSession,
  registerProjectRoutes,
} from '../src/project-router.ts'
import { ProjectSupervisor } from '../src/project-supervisor.ts'
import type { PersonalModelLaunchMeta } from '../src/shared.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-slim-host-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

interface MockGroup {
  id: string
  name: string
  sessionIds: string[]
  creator?: string
  dirName?: string
}

interface MockSummary {
  running: boolean
  updatedAt: number
  title?: string
  pendingQuestions?: unknown[]
}

interface MockPromptCall {
  requestId: string
  sessionId: string
  content: { type: string; text: string }[]
}

interface MockPromptContext {
  name: string
  order: number
  text: (ctx: { agent?: { session: { id: string } } }) => string
  interpolate?: boolean
}

type EventHandler = (...args: unknown[]) => unknown

interface RegisteredRoute {
  path: string
  handler: (req: IncomingMessage, res: ServerResponse, peer: { principal: { kind: string } }) => Promise<void>
}

interface MockQuestionRequest {
  agent?: { id: string }
  wait?: { callId: string }
  signal?: AbortSignal
  questions: {
    id: string
    question: string
    options?: { label: string }[]
    intent?: { kind: string }
  }[]
}

/** 极简内存 Cordis Context 桩 + 可变 ModelLaunchViewStore 桩（零 any）。 */
function createMockHost(initial?: {
  workspacePath?: string
  groups?: MockGroup[]
  archivedSessionIds?: string[]
  sessionHeaders?: Record<string, { id: string; createdAt: number; origin?: string }>
  liveEvents?: Record<string, unknown[]>
  summaries?: Record<string, MockSummary>
  modelLaunchMeta?: Record<string, PersonalModelLaunchMeta>
  sharedStorage?: Map<string, unknown>
}) {
  const storageValues = initial?.sharedStorage ?? new Map<string, unknown>()
  const eventHandlers = new Map<string, EventHandler[]>()
  const promptContexts: MockPromptContext[] = []
  let groups: MockGroup[] = (initial?.groups ?? []).map(g => ({ ...g, sessionIds: [...g.sessionIds] }))
  const archived = new Set<string>(initial?.archivedSessionIds ?? [])
  const headers: Record<string, { id: string; createdAt: number; origin?: string }> = {
    ...(initial?.sessionHeaders ?? {}),
  }
  const liveEvents: Record<string, unknown[]> = { ...(initial?.liveEvents ?? {}) }
  const summaries: Record<string, MockSummary> = { ...(initial?.summaries ?? {}) }
  const mlMeta = new Map<string, PersonalModelLaunchMeta>(Object.entries(initial?.modelLaunchMeta ?? {}))
  const promptCalls: MockPromptCall[] = []
  const routes: RegisteredRoute[] = []
  const wsPath = initial?.workspacePath ?? '/tmp/ws-mock'
  let createdSeq = 0

  const modelLaunchStore = {
    listGroupMetadata: async () => Object.fromEntries(mlMeta.entries()),
    setManualOverride: async (gid: string, p: { model: string; version: string; hardware: string }) => {
      mlMeta.set(gid, {
        model: p.model,
        version: p.version || 'default',
        hardware: p.hardware,
        source: 'manual',
      })
    },
    clearOverride: async (gid: string) => {
      mlMeta.delete(gid)
    },
  } as unknown as ModelLaunchViewStore

  const ctx = {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    effect: vi.fn((fn: () => unknown) => fn()),
    on(event: string, fn: EventHandler) {
      const list = eventHandlers.get(event) ?? []
      list.push(fn)
      eventHandlers.set(event, list)
      return () => {
        eventHandlers.set(event, (eventHandlers.get(event) ?? []).filter(i => i !== fn))
      }
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of eventHandlers.get(event) ?? []) fn(...args)
    },
    webServer: {
      register(entry: RegisteredRoute) {
        routes.push(entry)
        return () => {}
      },
    },
    storageDomain: {
      async open(spec: { name: string; global: { schema: { parse: (v: unknown) => unknown }; initial: unknown } }) {
        if (!storageValues.has(spec.name)) {
          storageValues.set(spec.name, structuredClone(spec.global.initial))
        } else {
          // 真实模拟 storage-domain 的 schema.parse 边界校验，确保旧 JSON 绝不报校验错！
          storageValues.set(spec.name, spec.global.schema.parse(storageValues.get(spec.name)))
        }
        return {
          global: {
            get: () => storageValues.get(spec.name),
            set: async (next: unknown) => { storageValues.set(spec.name, structuredClone(next)) },
          },
          close: async () => {},
        }
      },
    },
    agentGroups: {
      list: () => groups,
      groupOf: (sid: string) => groups.find(g => g.sessionIds.includes(sid)),
      addSession: async (gid: string, sid: string) => {
        const g = groups.find(item => item.id === gid)
        if (!g) throw new Error(`unknown group ${gid}`)
        if (!g.sessionIds.includes(sid)) g.sessionIds.push(sid)
        return g
      },
      replace: async (next: readonly MockGroup[]) => {
        groups = next.map(g => ({ ...g, sessionIds: [...g.sessionIds] }))
        return groups
      },
    },
    workspaceRegistry: {
      get archivedSessionIds() { return [...archived] },
      list: () => [{
        id: 'ws-1',
        path: wsPath,
        sessionIds: Object.keys(headers),
        getSessionHeaders: () => Object.values(headers),
      }],
      create: async () => ({ id: 'ws-1', path: wsPath, sessionIds: Object.keys(headers) }),
    },
    sessions: {
      get: (sid: string) => {
        if (!(sid in liveEvents) && !(sid in headers)) return undefined
        const evs = liveEvents[sid] ?? []
        return {
          id: sid,
          seq: evs.length,
          header: headers[sid] ?? { id: sid, createdAt: Date.now() },
          readEvents: async () => evs,
        }
      },
    },
    sessionQuery: {
      observeSession: async (sid: string) => ({
        data: { readEvents: async () => liveEvents[sid] ?? [] },
        [Symbol.dispose]: () => {},
      }),
    },
    sessionController: {
      list: async () => ({
        items: Object.entries(summaries).map(([sid, s]) => ({
          sessionId: sid,
          running: s.running,
          updatedAt: s.updatedAt,
          blank: false,
          agentAvailable: true,
          projections: {
            kind: 'sequenced',
            asOfSeq: 1,
            values: {
              ...(s.title ? { title: s.title } : {}),
              ...(s.pendingQuestions ? { userQuestions: { active: s.pendingQuestions, settled: [] } } : {}),
            },
          },
        })),
      }),
      create: async () => {
        const sid = `session-new-${++createdSeq}`
        headers[sid] = { id: sid, createdAt: Date.now() }
        summaries[sid] = { running: false, updatedAt: Date.now() }
        return { sessionId: sid }
      },
      rename: async ({ sessionId, title }: { sessionId: string; title: string }) => {
        const target = summaries[sessionId]
        if (target) target.title = title
        return { title, seq: 1 }
      },
      prompt: async (req: MockPromptCall) => {
        promptCalls.push(req)
        return { accepted: true }
      },
    },
    systemPrompt: {
      getContextOrder: () => 126,
      context: (entry: MockPromptContext) => { promptContexts.push(entry) },
    },
    get: () => undefined,
  } as unknown as Context

  async function invokeRoute(
    method: string,
    url: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const route = routes.find(r => url.startsWith(r.path))
    if (!route) throw new Error(`no registered route for ${url}`)
    const payload = body !== undefined ? JSON.stringify(body) : ''
    const req = Object.assign(
      Readable.from(payload ? [Buffer.from(payload)] : []),
      { method, url },
    ) as unknown as IncomingMessage
    let statusCode = 200
    let out = ''
    const res = {
      get statusCode() { return statusCode },
      set statusCode(v: number) { statusCode = v },
      setHeader() {},
      end(chunk?: string) { if (chunk) out += chunk },
    } as unknown as ServerResponse
    await route.handler(req, res, { principal: { kind: 'owner' } })
    const parsed: unknown = out ? JSON.parse(out) : null
    return { status: statusCode, json: parsed }
  }

  return {
    ctx,
    modelLaunchStore,
    mlMeta,
    storageValues,
    eventHandlers,
    promptContexts,
    promptCalls,
    invokeRoute,
    deleteGroup(gid: string) { groups = groups.filter(g => g.id !== gid) },
    setLiveEvents(sid: string, evs: unknown[]) { liveEvents[sid] = evs },
    setSummary(sid: string, s: MockSummary) { summaries[sid] = s },
    archive(sid: string) { archived.add(sid) },
  }
}

describe('Monotonic custom group ID & legacy migration', () => {
  it('never reuses custom:111 after deletion (in-process and across restart)', async () => {
    const sharedStorage = new Map<string, unknown>()
    const host1 = createMockHost({
      sharedStorage,
      groups: [
        { id: 'custom:110', name: '旧组 110', sessionIds: [] },
        { id: 'custom:111', name: '即将删除的组 111', sessionIds: [] },
      ],
    })
    const store1 = new ProjectBindingsStore(host1.ctx, host1.modelLaunchStore)
    expect(await store1.listChats()).toEqual([])

    host1.deleteGroup('custom:111')
    const gA = await createUniqueCustomGroup(host1.ctx, store1, '新群 A')
    expect(gA.id).toBe('custom:112')

    host1.deleteGroup('custom:112')
    const host2 = createMockHost({
      sharedStorage,
      groups: [{ id: 'custom:110', name: '旧组 110', sessionIds: [] }],
    })
    const store2 = new ProjectBindingsStore(host2.ctx, host2.modelLaunchStore)
    const gB = await createUniqueCustomGroup(host2.ctx, store2, '新群 B')
    expect(gB.id).toBe('custom:113')
    expect(gB.id).not.toBe('custom:111')
    expect(gB.id).not.toBe('custom:112')
  })

  it('migrates legacy JSON and drops residual workGroupIds & patrolNotifiedAt', async () => {
    const sharedStorage = new Map<string, unknown>([
      ['personal_project_bindings', {
        bindings: {
          'e2e-demo-model|v1|H20': {
            projectKey: 'e2e-demo-model|v1|H20',
            project: { model: 'e2e-demo-model', version: 'v1', hardware: 'H20' },
            kind: 'model-launch',
            chatId: 'oc_demo',
            chatLabel: 'Demo 群',
            assistantGroupId: 'custom:102',
            workGroupIds: ['custom:111'],
            updatedAt: 1700000000000,
          },
        },
        chatChannels: {
          oc_ordinary: {
            chatId: 'oc_ordinary',
            chatType: 'group',
            groupId: 'custom:105',
            chatLabel: '日常讨论群',
            botmuxSessionId: 'session-bmx-999',
            workGroupIds: ['custom:111'],
            updatedAt: 1700000001000,
          },
        },
        p2pAssistantGroupId: 'custom:107',
        followups: {
          'fu-old-1': {
            id: 'fu-old-1',
            projectKey: 'e2e-demo-model|v1|H20',
            chatId: 'oc_demo',
            title: '复核镜像',
            dueAt: 1700005000000,
            status: 'open',
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
        },
        patrolNotifiedAt: { 'chat:oc_demo': 1700000002000 },
        migratedRoutes: true,
      }],
    ])

    const host = createMockHost({
      sharedStorage,
      groups: [
        { id: 'custom:102', name: 'Demo 群', sessionIds: ['s-demo'] },
        { id: 'custom:105', name: '日常讨论群', sessionIds: ['s-ord'] },
        { id: 'custom:107', name: '平台主助理', sessionIds: ['s-p2p'] },
        { id: 'custom:111', name: '无关新分组', sessionIds: ['s-new'] },
      ],
      modelLaunchMeta: {
        'custom:102': { model: 'e2e-demo-model', version: 'v1', hardware: 'H20', source: 'manual' },
      },
    })
    const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
    const chats = await store.listChats()
    expect(chats.map(c => c.chatId).sort()).toEqual(['oc_demo', 'oc_ordinary', 'p2p:default'])
    expect((await store.getChatById('oc_ordinary'))?.botmuxSessionId).toBe('bmx-999')

    const reminders = await store.listReminders({ status: 'open' })
    expect(reminders).toHaveLength(1)
    expect(reminders[0]?.groupId).toBe('custom:102')
    expect(reminders[0]?.title).toBe('复核镜像')

    const persisted = sharedStorage.get('personal_project_bindings') as Record<string, unknown>
    expect(Object.keys(persisted).sort()).toEqual(['chats', 'nextCustomGroupSeq', 'reminders'])
    expect(persisted.nextCustomGroupSeq).toBe(112)

    const avatarCache = new ActorAvatarCache({ cacheDir: await makeTempDir(), fetcher: async () => null })
    const contextSvc = new ProjectContextService(
      host.ctx,
      host.modelLaunchStore,
      store,
      avatarCache,
      { chatFetcher: async () => [] },
    )
    const prompt111 = await contextSvc.buildPromptContextForSession('s-new')
    expect(prompt111).toContain('当前分组未关联模型上线项目')
    expect(prompt111).not.toContain('实时项目上下文：e2e-demo-model')
  })
})

describe('route-chat, bind/unbind single source of truth & dispatch', () => {
  it('routes new chat without touching modelLaunchStore and binds/unbinds via modelLaunchStore', async () => {
    const sharedStorage = new Map<string, unknown>()
    const avatarDir = await makeTempDir()
    const mount = (groups: MockGroup[], modelLaunchMeta: Record<string, PersonalModelLaunchMeta>) => {
      const host = createMockHost({ sharedStorage, groups, modelLaunchMeta })
      const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
      const avatars = new ActorAvatarCache({ cacheDir: avatarDir, fetcher: async () => null })
      const contextSvc = new ProjectContextService(
        host.ctx,
        host.modelLaunchStore,
        store,
        avatars,
        { chatFetcher: async () => [] },
      )
      const supervisor = new ProjectSupervisor(
        host.ctx,
        host.modelLaunchStore,
        store,
        contextSvc,
        (gid, ch) => ensureGroupSession(host.ctx, store, gid, ch),
        { startTimer: false },
      )
      registerProjectRoutes(host.ctx, {
        modelLaunchStore: host.modelLaunchStore,
        bindingsStore: store,
        contextService: contextSvc,
        supervisor,
        avatarCache: avatars,
      })
      return { host, store, contextSvc }
    }

    const inst1 = mount(
      [{ id: 'custom:50', name: '已有上线组', sessionIds: ['s-ml'] }],
      { 'custom:50': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' } },
    )

    interface RouteResp { dshSessionId: string; groupId: string; project: unknown; webUrl: string }
    const r1 = await inst1.host.invokeRoute('POST', '/api/personal/project/route-chat', {
      chatId: 'oc_new_chat',
      chatType: 'group',
      chatLabel: '新业务测试群',
      larkAppId: 'cli_bot_1',
      botmuxSessionId: 'session-bmx-100',
    })
    const r1Json = r1.json as RouteResp
    expect(r1.status).toBe(200)
    expect(r1Json.groupId).toBe('custom:51')
    expect(r1Json.project).toBeNull()
    expect(r1Json.webUrl).not.toContain('template=modellaunch')
    expect(inst1.host.mlMeta.get('custom:51')).toBeUndefined()

    const unboundMd = await inst1.contextSvc.buildPromptContextForSession(r1Json.dshSessionId)
    expect(unboundMd).toContain('当前分组未关联模型上线项目')
    expect(unboundMd).toContain('oc_new_chat')
    expect(unboundMd).toContain('deepseek-v4-1-flash / 261214 / TPU7X')

    const bindRes = await inst1.host.invokeRoute('POST', '/api/personal/project/bindings', {
      action: 'bind',
      chatId: 'oc_new_chat',
      model: 'deepseek-v4-1-flash',
      version: '261214',
      hardware: 'TPU7X',
    })
    expect(bindRes.status).toBe(200)
    expect((bindRes.json as { groupId: string }).groupId).toBe('custom:51')
    expect(inst1.host.mlMeta.get('custom:51')?.model).toBe('deepseek-v4-1-flash')

    interface BindingsResp { chats: unknown[]; bindings: { projectKey: string }[] }
    const listRes = await inst1.host.invokeRoute('GET', '/api/personal/project/bindings')
    const listJson = listRes.json as BindingsResp
    expect(listJson.chats).toHaveLength(1)
    expect(listJson.bindings).toHaveLength(1)
    expect(listJson.bindings[0]?.projectKey).toBe('deepseek-v4-1-flash|261214|TPU7X')

    const r2 = await inst1.host.invokeRoute('POST', '/api/personal/project/route-chat', {
      chatId: 'oc_new_chat',
      chatType: 'group',
    })
    const r2Json = r2.json as RouteResp
    expect(r2Json.groupId).toBe('custom:51')
    expect(r2Json.dshSessionId).toBe(r1Json.dshSessionId)
    expect(r2Json.webUrl).toContain('template=modellaunch')

    interface DispatchResp { groupId: string; markdownLink: string }
    const disp = await inst1.host.invokeRoute('POST', '/api/personal/project/dispatch', {
      chatId: 'oc_new_chat',
      newGroupName: '压测执行组',
      title: '1 QPS 冒烟',
      prompt: '请执行 1 QPS 冒烟测试',
      creator: 'liyang.112@bytedance.com',
    })
    const dispJson = disp.json as DispatchResp
    expect(disp.status).toBe(200)
    expect(dispJson.groupId).toBe('custom:52')
    expect(inst1.host.mlMeta.get('custom:52')?.model).toBe('deepseek-v4-1-flash')
    expect(dispJson.markdownLink).toContain('template=modellaunch')

    const unbindRes = await inst1.host.invokeRoute('POST', '/api/personal/project/bindings', {
      action: 'unbind',
      chatId: 'oc_new_chat',
    })
    expect(unbindRes.status).toBe(200)
    expect(inst1.host.mlMeta.get('custom:51')).toBeUndefined()
    const afterUnbind = await inst1.host.invokeRoute('GET', '/api/personal/project/bindings')
    const afterUnbindJson = afterUnbind.json as BindingsResp
    expect(afterUnbindJson.chats).toHaveLength(1)
    expect(afterUnbindJson.bindings).toHaveLength(0)
  })
})

describe('ProjectContextService: dual-pool 40 msgs, peer AI excerpts, refreshContext & question race', () => {
  it('merges 40 dual-pool messages, extracts ≤160 char peer excerpt, and survives refreshContext()', async () => {
    expect(detectFeishuMentionsBot({ content: '请联系 liyang.112@bytedance.com 核对' })).toBe(false)
    expect(detectFeishuMentionsBot({ mentions: [{ id: 'ou_bot_1', name: '项目助手', is_bot: true }] })).toBe(true)
    expect(buildSessionWebUrl('http://10.37.242.122:3096', 's1', 'custom:9')).not.toContain('template=modellaunch')
    expect(
      buildSessionWebUrl('http://10.37.242.122:3096', 's1', 'custom:9', { template: 'modellaunch' }),
    ).toContain('template=modellaunch')

    const mk = (id: string, ts: number, kind: 'feishu' | 'dsh', om?: string): HumanMessageEntry => ({
      id,
      timestamp: ts,
      timeText: '10:00',
      sender: '李洋',
      source: kind === 'feishu' ? '飞书群' : 'DSH·组',
      sourceKind: kind,
      text: id,
      truncated: false,
      ...(om ? { feishuMessageId: om } : {}),
    })
    const dshPool = [
      mk('d-dup', 100, 'dsh', 'om_same'),
      ...Array.from({ length: 30 }, (_, i) => mk(`d-${i}`, 200 + i, 'dsh')),
    ]
    const feishuPool = [
      mk('f-dup', 100, 'feishu', 'om_same'),
      ...Array.from({ length: 5 }, (_, i) => mk(`f-${i}`, 300 + i, 'feishu')),
    ]
    const merged = mergeAndDedupeHumanMessages(dshPool, feishuPool, 40)
    expect(merged).toHaveLength(36)
    expect(merged.filter(m => m.feishuMessageId === 'om_same')).toHaveLength(1)

    const wsDir = await makeTempDir()
    const runDir = join(wsDir, '.tmp', 'ml-run-1')
    await mkdir(runDir, { recursive: true })
    await writeFile(
      join(runDir, 'run.json'),
      JSON.stringify({
        target: { service_id: 'msrv-test-99' },
        feishu_report_url: 'https://bytedance.larkoffice.com/docx/abc123',
      }),
    )
    await writeFile(join(runDir, 'ledger.jsonl'), `${JSON.stringify({ stage: 'stress', type: 'done' })}\n`)

    const longReply = '压测结论汇总：'.repeat(40)
    const host = createMockHost({
      workspacePath: wsDir,
      groups: [
        { id: 'custom:10', name: '模型群', sessionIds: ['s-chat'], creator: 'liyang.112' },
        { id: 'custom:11', name: '压测组', sessionIds: ['s-work'], creator: 'liyang.112', dirName: 'ml-run-1' },
      ],
      modelLaunchMeta: {
        'custom:10': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'manual' },
        'custom:11': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
      },
      summaries: {
        's-chat': { running: false, updatedAt: 2000, title: '群对话' },
        's-work': { running: false, updatedAt: 3000, title: '阶梯压测' },
      },
      liveEvents: {
        's-work': [
          {
            seq: 1,
            time: 1700001000000,
            type: 'user/message',
            data: { source: { kind: 'user', sender: 'liyang.112' }, content: [{ type: 'text', text: '跑 40 QPS 压测' }] },
          },
          {
            seq: 2,
            time: 1700001001000,
            type: 'tool/call',
            data: { callId: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' },
          },
          {
            seq: 3,
            time: 1700001005000,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: longReply }] } },
          },
        ],
        's-chat': [
          {
            seq: 1,
            time: 1700001006000,
            type: 'user/message',
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '[系统感知:子会话结果] 内部噪音必须排除' }] },
          },
          {
            seq: 2,
            time: 1700001007000,
            type: 'user/message',
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: '现在压测进展如何？\n[飞书元信息: msg=om_q1 | 发信人=李洋(liyang.112/ou_1)]' }],
            },
          },
        ],
      },
    })
    const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
    await store.upsertChat({
      chatId: 'oc_ml_1',
      groupId: 'custom:10',
      chatType: 'group',
      chatLabel: 'Flash 上线群',
      larkAppId: 'cli_ml',
    })
    const avatars = new ActorAvatarCache({ cacheDir: await makeTempDir(), fetcher: async () => null })
    const feishuRaw: FeishuChatRawMessage[] = [
      { messageId: 'om_q1', timestamp: 1700001007000, sender: '李洋', text: '现在压测进展如何？', mentionsBot: true },
      { messageId: 'om_q2', timestamp: 1700001008000, sender: '张三', text: '刚换完镜像，晚点看 TPOT' },
    ]
    const contextSvc = new ProjectContextService(
      host.ctx,
      host.modelLaunchStore,
      store,
      avatars,
      { chatFetcher: async () => feishuRaw },
    )
    contextSvc.registerPromptInjection()

    const assembleHandler = host.eventHandlers.get('system-prompt/assemble')?.[0]
    expect(assembleHandler).toBeDefined()
    const assembly = { contexts: [{ name: PROJECT_CONTEXT_NAME, text: '', interpolate: true }] }
    const sessionStub = { id: 's-chat', header: { origin: 'user' } }
    await assembleHandler?.(
      assembly,
      { agent: { session: sessionStub }, signal: new AbortController().signal },
      async () => assembly,
    )

    // runtime-context 仅包含 ~250-350B 准静态坐标，不含动态原话/摘录，多轮稳定不破 KV-Cache
    const staticText = assembly.contexts[0]?.text ?? ''
    expect(staticText.length).toBeGreaterThan(80)
    expect(staticText.length).toBeLessThan(500)
    expect(staticText).toContain('sessionId=s-chat')
    expect(staticText).toContain('groupId=custom:10')
    expect(staticText).toContain('deepseek-v4-1-flash / 261214 / TPU7X')
    expect(staticText).toContain('oc_ml_1')
    expect(staticText).not.toContain('msrv-test-99')
    expect(staticText).not.toContain('刚换完镜像，晚点看 TPOT')
    expect(MAX_SINGLE_MESSAGE_CHARS).toBe(300)

    const assembly2 = { contexts: [{ name: PROJECT_CONTEXT_NAME, text: '', interpolate: true }] }
    await assembleHandler?.(
      assembly2,
      { agent: { session: sessionStub }, signal: new AbortController().signal },
      async () => assembly2,
    )
    expect(assembly2.contexts[0]?.text).toBe(staticText)

    const registeredCtx = host.promptContexts.find(c => c.name === PROJECT_CONTEXT_NAME)
    expect(registeredCtx?.text({ agent: { session: sessionStub } })).toBe(staticText)

    // 非项目助理的普通业务分组与未分组会话：保持 DSH 原有逻辑，零注入（runtime-context 为空，pre-step 0 追加）
    const workAssembly = { contexts: [{ name: PROJECT_CONTEXT_NAME, text: '', interpolate: true }] }
    const workSessionStub = { id: 's-work', header: { origin: 'user' }, surface: { nodes: [] } }
    await assembleHandler?.(
      workAssembly,
      { agent: { session: workSessionStub }, signal: new AbortController().signal },
      async () => workAssembly,
    )
    expect(workAssembly.contexts[0]?.text).toBe('')
    expect(registeredCtx?.text({ agent: { session: workSessionStub } })).toBe('')

    const preStepHandler = host.eventHandlers.get('agent/pre-step')?.[0]
    const workDecision = await preStepHandler?.(
      { agent: { session: workSessionStub }, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: unknown[] }
    expect(workDecision.messages).toHaveLength(0)

    const ungroupedStub = { id: 's-ungrouped', header: { origin: 'user' }, surface: { nodes: [] } }
    expect(await contextSvc.buildStaticCoordinateContext('s-ungrouped')).toBe('')
    const ungroupedDecision = await preStepHandler?.(
      { agent: { session: ungroupedStub }, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] }),
    ) as { kind: string; messages: unknown[] }
    expect(ungroupedDecision.messages).toHaveLength(0)

    // 全量渲染（供 GET /map?format=markdown）仍输出完整客观事实 + 摘录 ≤160 字
    const fullMarkdown = await contextSvc.buildPromptContextForSession('s-chat')
    expect(fullMarkdown).toContain('msrv-test-99')
    expect(fullMarkdown).toContain('stress:done')
    expect(fullMarkdown).toContain('https://bytedance.larkoffice.com/docx/abc123')
    expect(fullMarkdown).toContain('同行 AI 最近结论')
    expect(fullMarkdown).toContain('刚换完镜像，晚点看 TPOT')
    expect(fullMarkdown).not.toContain('内部噪音必须排除')

    const excerptLine = fullMarkdown.split('\n').find(l => l.includes('同行 AI 最近结论')) ?? ''
    const excerptBody = excerptLine.split('）：')[1] ?? ''
    expect(excerptBody.length).toBeGreaterThan(0)
    expect(excerptBody.length).toBeLessThanOrEqual(MAX_ASSISTANT_EXCERPT_CHARS + 1)

    const digest = await contextSvc.readSessionDigest('s-work', { maxTurns: 5 })
    expect(digest?.turns).toHaveLength(1)
    expect(digest?.turns[0]?.toolsUsed).toEqual(['bash'])
    expect(parseDshUserMessageText('[系统感知:到点提醒] test').isInternal).toBe(true)
  })

  it('injects baseline & pure delta via agent/pre-step with step gating, self-echo exclusion, compaction self-heal & rebind', async () => {
    let fakeNow = 1_700_002_000_000
    const feishuMessages: FeishuChatRawMessage[] = [
      { messageId: 'om_self_1', timestamp: fakeNow - 20_000, sender: '李洋', text: '本会话自己的提问', mentionsBot: true },
      { messageId: 'om_ext_1', timestamp: fakeNow - 10_000, sender: '张三', text: '外部群友初始消息' },
    ]
    const host = createMockHost({
      groups: [
        { id: 'custom:60', name: '项目群', sessionIds: ['s-chat'], creator: 'liyang.112' },
        { id: 'custom:61', name: '压测组', sessionIds: ['s-work'], creator: 'liyang.112' },
      ],
      modelLaunchMeta: {
        'custom:60': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'manual' },
        'custom:61': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'manual' },
      },
      summaries: {
        's-chat': { running: false, updatedAt: fakeNow, title: '群对话' },
        's-work': { running: false, updatedAt: fakeNow, title: '压测任务' },
      },
      liveEvents: {
        's-chat': [
          {
            seq: 1,
            time: fakeNow - 20_000,
            type: 'user/message',
            data: {
              source: { kind: 'user' },
              content: [{ type: 'text', text: '本会话自己的提问\n[飞书元信息: msg=om_self_1 | 发信人=李洋]' }],
            },
          },
          {
            seq: 2,
            time: fakeNow - 19_000,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '本会话自己的历史回复不应自回声' }] } },
          },
        ],
        's-work': [
          {
            seq: 1,
            time: fakeNow - 15_000,
            type: 'user/message',
            data: { source: { kind: 'user', sender: 'liyang.112' }, content: [{ type: 'text', text: '启动压测' }] },
          },
          {
            seq: 2,
            time: fakeNow - 12_000,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '压测已完成，P99 达标' }] } },
          },
        ],
      },
    })
    const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
    await store.upsertChat({ chatId: 'oc_delta', groupId: 'custom:60', chatType: 'group', chatLabel: 'Delta 群' })
    const avatars = new ActorAvatarCache({ cacheDir: await makeTempDir(), fetcher: async () => null })
    const contextSvc = new ProjectContextService(
      host.ctx,
      host.modelLaunchStore,
      store,
      avatars,
      { chatFetcher: async () => [...feishuMessages], now: () => fakeNow },
    )
    contextSvc.registerPromptInjection()

    const preStep = host.eventHandlers.get('agent/pre-step')?.[0]
    expect(preStep).toBeDefined()

    interface DecisionOut {
      kind: 'allow' | 'reject'
      messages: { id?: string; content: { type: string; text: string }[]; source?: { kind?: string } }[]
    }
    const surfaceNodes: number[] = [1, 2]
    const agentStub = {
      session: {
        id: 's-chat',
        header: { origin: 'user' },
        surface: { get nodes() { return surfaceNodes } },
      },
    }
    const baseMsg = { id: 'u-base', content: [{ type: 'text', text: '用户当前输入' }] }
    const runPreStep = async (step: number): Promise<DecisionOut> => (
      await preStep?.(
        { agent: agentStub, turn: 1, step, messages: [baseMsg], signal: new AbortController().signal },
        async () => ({ kind: 'allow', messages: [baseMsg] }),
      ) as DecisionOut
    )

    // 1. 首轮 step === 1：末尾追加基线，排除本会话自身原话与自身 AI 摘录
    const d1 = await runPreStep(1)
    expect(d1.messages).toHaveLength(2)
    expect(d1.messages[0]).toBe(baseMsg)
    const baselineMsg = d1.messages[1]
    const baselineText = baselineMsg?.content[0]?.text ?? ''
    expect(baselineMsg?.source?.kind).toBe('project-context')
    expect(baselineText).toContain('<system-reminder>')
    expect(baselineText).toContain('# 项目实时上下文基线')
    expect(baselineText).toContain('外部群友初始消息')
    expect(baselineText).toContain('压测已完成，P99 达标')
    expect(baselineText).not.toContain('本会话自己的提问')
    expect(baselineText).not.toContain('本会话自己的历史回复不应自回声')

    // 模拟宿主落盘基线事件，记录 baselineSeq = 42
    surfaceNodes.push(42)
    host.ctx.emit('session/event', { id: 's-chat' }, {
      seq: 42,
      type: 'user/message',
      data: { id: baselineMsg?.id, source: { kind: 'project-context' }, content: baselineMsg?.content ?? [] },
    })

    // 2. 同轮 step === 2（未换绑）：严格 0 字节不追加
    const d2 = await runPreStep(2)
    expect(d2.messages).toHaveLength(1)

    // 3. 下一轮 step === 1 无外部变动（即便本会话自己新增了一轮对话）：严格 0 字节不追加
    fakeNow += 10_000
    host.setLiveEvents('s-chat', [
      {
        seq: 1,
        time: fakeNow - 30_000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '本会话自己的提问\n[飞书元信息: msg=om_self_1 | 发信人=李洋]' }] },
      },
      {
        seq: 2,
        time: fakeNow - 29_000,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: '本会话自己的历史回复不应自回声' }] } },
      },
      {
        seq: 3,
        time: fakeNow - 1_000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '本会话第二轮追问' }] },
      },
    ])
    const d3 = await runPreStep(1)
    expect(d3.messages).toHaveLength(1)

    // 4. 外部群新增 1 条消息 -> 下一轮 step === 1 仅追加极短增量，绝不重抄全量基线
    fakeNow += 10_000
    feishuMessages.push({ messageId: 'om_ext_2', timestamp: fakeNow - 500, sender: '王五', text: '刚把镜像切到 v2 了' })
    const d4 = await runPreStep(1)
    expect(d4.messages).toHaveLength(2)
    const deltaText = d4.messages[1]?.content[0]?.text ?? ''
    expect(deltaText).toContain('# 项目实时上下文增量')
    expect(deltaText).toContain('刚把镜像切到 v2 了')
    expect(deltaText).not.toContain('外部群友初始消息')
    expect(deltaText).not.toContain('压测已完成，P99 达标')

    // 5. 压缩自愈：移除 baselineSeq = 42 后自动重发基线
    surfaceNodes.splice(surfaceNodes.indexOf(42), 1)
    const d5 = await runPreStep(1)
    expect(d5.messages).toHaveLength(2)
    expect(d5.messages[1]?.content[0]?.text).toContain('# 项目实时上下文基线')

    // 6. 换绑 scopeKey 后哪怕在 step === 2 也立刻刷新新基线
    await host.modelLaunchStore.setManualOverride('custom:60', {
      model: 'doubao-seed-2-5',
      version: '261222',
      hardware: 'H20',
    })
    const d6 = await runPreStep(2)
    expect(d6.messages).toHaveLength(2)
    expect(d6.messages[1]?.content[0]?.text).toContain('# 项目实时上下文基线：doubao-seed-2-5 / 261222 / H20')
  })

  it('picks the most recently active chat (updatedAt DESC) when multiple chats share one project, and dedupes 90s content overlap without om_xxx', async () => {
    // 1. 无 om_xxx 的首条消息 90 秒窗口同正文去重
    const t0 = 1_700_005_000_000
    const feishuFirst: HumanMessageEntry = {
      id: 'feishu:om_first',
      feishuMessageId: 'om_first',
      timestamp: t0,
      timeText: '12:00',
      sender: '李洋',
      source: '飞书群',
      sourceKind: 'feishu',
      text: '  帮我看下这个群的压测进展  ',
      truncated: false,
    }
    const dshFirstNoOm: HumanMessageEntry = {
      id: 'dsh:s-new:1',
      sessionId: 's-new',
      timestamp: t0 + 5_000,
      timeText: '12:00',
      sender: '李洋',
      source: 'DSH·新群',
      sourceKind: 'dsh',
      text: '帮我看下这个群的压测进展',
      truncated: false,
    }
    const dshLaterSameText: HumanMessageEntry = {
      id: 'dsh:s-new:2',
      sessionId: 's-new',
      timestamp: t0 + 120_000,
      timeText: '12:02',
      sender: '李洋',
      source: 'DSH·新群',
      sourceKind: 'dsh',
      text: '帮我看下这个群的压测进展',
      truncated: false,
    }
    const deduped = mergeAndDedupeHumanMessages([dshFirstNoOm, dshLaterSameText], [feishuFirst], 40)
    expect(deduped).toHaveLength(2)
    expect(deduped[0]?.id).toBe('feishu:om_first')
    expect(deduped[0]?.sessionId).toBe('s-new')
    expect(deduped[1]?.id).toBe('dsh:s-new:2')

    // 2. 多群同项目时子会话按 updatedAt DESC 选中最新活跃群（而非老群 custom:102）
    const sharedStorage = new Map<string, unknown>([
      ['personal_project_bindings', {
        nextCustomGroupSeq: 121,
        chats: {
          oc_old: { chatId: 'oc_old', groupId: 'custom:102', chatType: 'group', chatLabel: '老项目群', updatedAt: 1000 },
          oc_new: { chatId: 'oc_new', groupId: 'custom:120', chatType: 'group', chatLabel: '新活跃群', updatedAt: 5000 },
        },
        reminders: {},
      }],
    ])
    const host = createMockHost({
      sharedStorage,
      groups: [
        { id: 'custom:102', name: '老项目群', sessionIds: ['s-old-chat'] },
        { id: 'custom:110', name: '压测工作组', sessionIds: ['s-work'] },
        { id: 'custom:120', name: '新活跃群', sessionIds: ['s-new-chat'] },
      ],
      modelLaunchMeta: {
        'custom:102': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'manual' },
        'custom:110': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'manual' },
        'custom:120': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'manual' },
      },
    })
    const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
    const avatars = new ActorAvatarCache({ cacheDir: await makeTempDir(), fetcher: async () => null })
    const contextSvc = new ProjectContextService(
      host.ctx,
      host.modelLaunchStore,
      store,
      avatars,
      { chatFetcher: async () => [] },
    )

    const workSnap = await contextSvc.buildScopeSnapshot({ sessionId: 's-work' })
    expect(workSnap?.chat?.chatId).toBe('oc_new')
    // 业务工作会话本身不做自动注入，保持原样；但助理会话与后端快照均对齐最新活跃群
    expect(await contextSvc.buildStaticCoordinateContext('s-work')).toBe('')
    const newChatStatic = await contextSvc.buildStaticCoordinateContext('s-new-chat')
    expect(newChatStatic).toContain('oc_new')
    expect(newChatStatic).not.toContain('oc_old')

    // 老群主会话自身仍优先看到自己的 directChat
    const oldChatSnap = await contextSvc.buildScopeSnapshot({ sessionId: 's-old-chat' })
    expect(oldChatSnap?.chat?.chatId).toBe('oc_old')
  })

  it('races ask_user_question with Web UI, aborts uiSignal, suspends on NO_PROVIDER, and bypasses approval', async () => {
    const host = createMockHost({
      groups: [
        { id: 'custom:20', name: '项目群', sessionIds: ['s-chat'] },
        { id: 'custom:21', name: '工作组', sessionIds: ['s-work'] },
      ],
      modelLaunchMeta: {
        'custom:20': { model: 'demo', version: 'v1', hardware: 'H20', source: 'manual' },
        'custom:21': { model: 'demo', version: 'v1', hardware: 'H20', source: 'manual' },
      },
    })
    const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
    await store.upsertChat({ chatId: 'oc_race', groupId: 'custom:20', chatType: 'group' })
    const avatars = new ActorAvatarCache({ cacheDir: await makeTempDir(), fetcher: async () => null })
    const contextSvc = new ProjectContextService(
      host.ctx,
      host.modelLaunchStore,
      store,
      avatars,
      { chatFetcher: async () => [] },
    )
    contextSvc.registerBlockingQuestionInterceptor()
    const handler = host.eventHandlers.get('user-questions/request')?.[0]
    expect(handler).toBeDefined()

    let observedUiSignal: AbortSignal | undefined
    const request: MockQuestionRequest = {
      agent: { id: 's-work' },
      wait: { callId: 'call-race-1' },
      signal: new AbortController().signal,
      questions: [{ id: 'q1', question: '是否切流？', options: [{ label: '是' }, { label: '否' }] }],
    }
    const racePromise = handler?.(request, () => {
      observedUiSignal = request.signal
      return new Promise(() => {})
    }) as Promise<{ answers: unknown[] }>
    await Promise.resolve()
    expect(observedUiSignal?.aborted).toBe(false)
    const ans = contextSvc.answerBlockingQuestion('s-work', { callId: 'call-race-1', textFallback: '是' })
    expect(ans.resolved).toBe(true)
    const result = await racePromise
    expect(result.answers).toEqual([{ id: 'q1', selected: ['是'] }])
    expect(observedUiSignal?.aborted).toBe(true)

    const req2: MockQuestionRequest = {
      agent: { id: 's-work' },
      wait: { callId: 'call-noprov-2' },
      questions: [{ id: 'q2', question: '确认卡型？' }],
    }
    const noProvPromise = handler?.(req2, async () => {
      throw Object.assign(new Error('no browser'), { code: 'NO_PROVIDER' })
    }) as Promise<{ answers: unknown[] }>
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    contextSvc.answerBlockingQuestion('s-work', { callId: 'call-noprov-2', textFallback: 'TPU7X' })
    expect((await noProvPromise).answers).toEqual([{ id: 'q2', selected: [], custom: 'TPU7X' }])

    const approvalReq: MockQuestionRequest = {
      agent: { id: 's-work' },
      questions: [{ id: 'a1', question: '确认删除？', intent: { kind: 'approval' } }],
    }
    const nextSpy = vi.fn(async () => ({ answers: [{ id: 'a1', selected: ['allow'] }] }))
    await handler?.(approvalReq, nextSpy)
    expect(nextSpy).toHaveBeenCalledTimes(1)
    expect(contextSvc.listBlockingQuestions('s-work')).toEqual([])
  })
})

describe('ProjectSupervisor: Perception 2 & Perception 3', () => {
  it('self-excludes chat/subagent, debounces signals, triggers reminders once across restart, and keeps dryRun read-only', async () => {
    vi.useFakeTimers()
    try {
      let fakeNow = 1_700_000_000_000
      const sharedStorage = new Map<string, unknown>()
      const host = createMockHost({
        sharedStorage,
        groups: [
          { id: 'custom:30', name: '项目群', sessionIds: ['s-chat'] },
          { id: 'custom:31', name: '压测工作组', sessionIds: ['s-work', 's-sub'] },
        ],
        sessionHeaders: {
          's-chat': { id: 's-chat', createdAt: fakeNow, origin: 'user' },
          's-work': { id: 's-work', createdAt: fakeNow, origin: 'user' },
          's-sub': { id: 's-sub', createdAt: fakeNow, origin: 'subagent' },
        },
        modelLaunchMeta: {
          'custom:30': { model: 'seed-2-5', version: '261220', hardware: 'TK300', source: 'manual' },
          'custom:31': { model: 'seed-2-5', version: '261220', hardware: 'TK300', source: 'manual' },
        },
      })
      const store = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
      await store.upsertChat({ chatId: 'oc_sup', groupId: 'custom:30', chatType: 'group', chatLabel: 'Seed 上线群' })
      const avatars = new ActorAvatarCache({ cacheDir: await makeTempDir(), fetcher: async () => null })
      const contextSvc = new ProjectContextService(
        host.ctx,
        host.modelLaunchStore,
        store,
        avatars,
        { chatFetcher: async () => [], now: () => fakeNow },
      )
      contextSvc.registerBlockingQuestionInterceptor()

      const supervisor = new ProjectSupervisor(
        host.ctx,
        host.modelLaunchStore,
        store,
        contextSvc,
        (gid, ch) => ensureGroupSession(host.ctx, store, gid, ch),
        { debounceMs: 5_000, questionTimeoutMs: 10 * 60_000, now: () => fakeNow, startTimer: false },
      )

      expect(await supervisor.enqueueChildSignal('s-chat', 'completed')).toBe(false)
      expect(await supervisor.enqueueChildSignal('s-sub', 'completed')).toBe(false)

      expect(await supervisor.enqueueChildSignal('s-work', 'completed')).toBe(true)
      expect(await supervisor.enqueueChildSignal('s-work', 'error', 'OOM killed')).toBe(true)
      expect(host.promptCalls).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(5_100)
      expect(host.promptCalls).toHaveLength(1)
      expect(host.promptCalls[0]?.sessionId).toBe('s-chat')
      expect(host.promptCalls[0]?.requestId).toMatch(/^proj-sup-/)
      expect(host.promptCalls[0]?.content[0]?.text).toContain('[系统感知:子会话结果]')
      expect(host.promptCalls[0]?.content[0]?.text).toContain('OOM killed')

      const rem = await store.addReminder({
        groupId: 'custom:30',
        chatId: 'oc_sup',
        title: '16:00 复核镜像',
        dueAt: fakeNow + 60_000,
      })
      const uqHandler = host.eventHandlers.get('user-questions/request')?.[0]
      expect(uqHandler).toBeDefined()
      const blockingPromise = uqHandler?.(
        { agent: { id: 's-work' }, wait: { callId: 'call-to-1' }, questions: [{ id: 'q1', question: '继续压测？' }] },
        () => new Promise(() => {}),
      ) as Promise<unknown>
      await Promise.resolve()

      fakeNow += 11 * 60_000

      const dryReport = await supervisor.runPatrolOnce({ dryRun: true })
      expect(dryReport.findings.map(f => f.kind).sort()).toEqual(['question_timeout', 'reminder_due'])
      expect(host.promptCalls).toHaveLength(1)
      expect((await store.listReminders({ status: 'open' }))[0]?.notifiedAt).toBeUndefined()

      const realReport = await supervisor.runPatrolOnce({ dryRun: false })
      expect(realReport.findings).toHaveLength(2)
      expect(host.promptCalls).toHaveLength(3)
      expect(host.promptCalls[1]?.content[0]?.text).toContain('[系统感知:到点提醒]')
      expect(host.promptCalls[2]?.content[0]?.text).toContain('[系统感知:待拍板超时]')
      expect((await store.listReminders({ status: 'open' })).find(r => r.id === rem.id)?.notifiedAt).toBe(fakeNow)

      const repeatReport = await supervisor.runPatrolOnce({ dryRun: false })
      expect(repeatReport.findings).toHaveLength(0)
      expect(host.promptCalls).toHaveLength(3)

      const storeAfterRestart = new ProjectBindingsStore(host.ctx, host.modelLaunchStore)
      const supAfterRestart = new ProjectSupervisor(
        host.ctx,
        host.modelLaunchStore,
        storeAfterRestart,
        contextSvc,
        (gid, ch) => ensureGroupSession(host.ctx, storeAfterRestart, gid, ch),
        { now: () => fakeNow + 60_000, startTimer: false },
      )
      contextSvc.answerBlockingQuestion('s-work', { callId: 'call-to-1', textFallback: '继续' })
      await blockingPromise
      const afterRestartReport = await supAfterRestart.runPatrolOnce({ dryRun: false })
      expect(afterRestartReport.findings).toHaveLength(0)
      expect(host.promptCalls).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
