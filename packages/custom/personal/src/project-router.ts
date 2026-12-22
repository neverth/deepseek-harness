/**
 * 项目协同控制面 HTTP 路由（`/api/personal/project/*`）与单调 ID 动态路由实现。
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentGroupInput, AgentGroupRecord } from '@deepseek-ai/dsh-agent-groups'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { AskUserQuestionAnswerItem } from '@deepseek-ai/dsh-user-questions'
import type { ActorAvatarCache } from './actor-avatars.ts'
import type { ModelLaunchViewStore } from './model-launch-store.ts'
import { buildProjectKey, normalizeProjectIdentity, type ProjectBindingsStore } from './project-bindings.ts'
import {
  buildSessionWebUrl,
  DEFAULT_HUMAN_MESSAGE_LIMIT,
  MAX_HUMAN_MESSAGE_LIMIT,
  renderScopeContextMarkdown,
  type ProjectContextService,
  type ScopeSelectorInput,
} from './project-context.ts'
import type { ProjectSupervisor } from './project-supervisor.ts'
import { PERSONAL_PROJECT_BASE_PATH, type ChatGroupLink, type ProjectIdentity } from './shared.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function baseUrl(): string {
  return (process.env.DSH_WEB_URL?.trim() || 'http://10.37.242.122:3096').replace(/\/+$/u, '')
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  const parsed: unknown = text === '' ? {} : JSON.parse(text)
  return isRec(parsed) ? parsed : undefined
}

async function resolveWorkspace(ctx: Context, cwd?: string) {
  const list = ctx.workspaceRegistry.list()
  const target = cwd?.trim()
    || list.find(w => w.path.endsWith('/ark_all'))?.path
    || list[0]?.path
    || join(homedir(), 'gitlab', 'ark_all')
  try {
    return await ctx.workspaceRegistry.create(target)
  } catch {
    return list[0]
  }
}

/** 统一解析查询参数或 JSON 体中的作用域选择器。 */
export function parseSelectorQuery(input: URLSearchParams | Record<string, unknown>): ScopeSelectorInput {
  const get = (k: string): string | undefined => {
    const v = input instanceof URLSearchParams ? (input.get(k)?.trim() ?? '') : str(input[k])
    return v || undefined
  }
  const ps = !(input instanceof URLSearchParams) && isRec(input.project) ? input.project : undefined
  const model = (ps ? str(ps.model) : '') || get('model')
  const version = (ps ? str(ps.version) : '') || get('version')
  const hardware = (ps ? str(ps.hardware) : '') || get('hardware')
  const sessionId = get('sessionId') ?? get('fromSessionId')
  const chatId = get('chatId')
  const groupId = get('groupId')
  const projectKey = get('projectKey')
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(groupId ? { groupId } : {}),
    ...(projectKey ? { projectKey } : {}),
    ...(model && hardware ? { project: { model, version: version || 'default', hardware } } : {}),
  }
}

function hasSelector(s: ScopeSelectorInput): boolean {
  return Boolean(s.sessionId || s.chatId || s.groupId || s.projectKey || s.project)
}

/** 创建单调递增 `custom:<n>` 分组（已删编号永不复用）。 */
export async function createUniqueCustomGroup(
  ctx: Context,
  bindingsStore: ProjectBindingsStore,
  name: string,
  creator?: string,
): Promise<AgentGroupRecord> {
  const existing = ctx.agentGroups.list()
  const newId = await bindingsStore.allocateCustomGroupId(existing.map(g => g.id))
  const inputs: AgentGroupInput[] = existing.map(g => ({
    id: g.id,
    name: g.name,
    sessionIds: g.sessionIds,
    ...(g.creator ? { creator: g.creator } : {}),
  }))
  inputs.push({
    id: newId,
    name: name.trim(),
    sessionIds: [],
    ...(creator?.trim() ? { creator: creator.trim() } : {}),
  })
  const created = (await ctx.agentGroups.replace(inputs)).find(g => g.id === newId)
  if (!created) throw new Error(`failed to create custom group '${name}'`)
  return created
}

function createdAtMs(ctx: Context, sid: SessionId): number {
  const parse = (raw: unknown): number => {
    const t = typeof raw === 'number' ? raw : Date.parse(String(raw))
    return Number.isFinite(t) ? t : 0
  }
  const live = ctx.sessions.get(sid)
  if (live) {
    const t = parse(live.header.createdAt)
    if (t > 0) return t
  }
  for (const ws of ctx.workspaceRegistry.list()) {
    const h = ws.getSessionHeaders().find(i => i.id === sid)
    if (h) {
      const t = parse(h.createdAt)
      if (t > 0) return t
    }
  }
  return 0
}

/** 选出分组最新未归档会话，若无则自动创建、挂入分组并命名。 */
export async function ensureLatestUnarchivedSessionInGroup(
  ctx: Context,
  options: { readonly groupId: string; readonly titlePrefix: string; readonly cwd?: string },
) {
  const group = ctx.agentGroups.list().find(g => g.id === options.groupId)
  if (!group) throw new Error(`custom group '${options.groupId}' not found`)
  const archived = new Set<string>(ctx.workspaceRegistry.archivedSessionIds)
  const unarchived = group.sessionIds.filter(id => !archived.has(id))
  if (unarchived.length > 0) {
    const listRes = await ctx.sessionController.list({}, new AbortController().signal).catch(() => ({ items: [] }))
    const upd = new Map(listRes.items.map(i => [i.sessionId, i.updatedAt]))
    const picked = unarchived
      .map((sid, idx) => ({ sid, createdAt: createdAtMs(ctx, sid), updatedAt: upd.get(sid) ?? 0, idx }))
      .sort((a, b) => b.createdAt - a.createdAt || b.idx - a.idx || b.updatedAt - a.updatedAt)[0]
    if (picked) return { dshSessionId: picked.sid, groupId: group.id, isNew: false }
  }
  const ws = await resolveWorkspace(ctx, options.cwd)
  const created = ws
    ? await ctx.sessionController.create({ workspaceId: ws.id })
    : await ctx.sessionController.create({ cwd: options.cwd ?? join(homedir(), 'gitlab', 'ark_all') })
  await ctx.agentGroups.addSession(group.id, created.sessionId)
  await ctx.sessionController
    .rename({ sessionId: created.sessionId, title: `${options.titlePrefix} #${String(group.sessionIds.length + 1)}` })
    .catch(() => {})
  return { dshSessionId: created.sessionId, groupId: group.id, isNew: true }
}

/** 确保分组（及可选飞书通道）存在并返回最新未归档会话。 */
export async function ensureGroupSession(
  ctx: Context,
  bindingsStore: ProjectBindingsStore,
  groupId: string,
  chat?: ChatGroupLink,
  opts?: { readonly cwd?: string; readonly creator?: string },
) {
  let targetId = groupId
  if (!ctx.agentGroups.list().some(g => g.id === targetId)) {
    const name = chat?.chatType === 'p2p'
      ? '平台主助理'
      : (chat?.chatLabel ?? (chat ? `飞书群 · ${chat.chatId.slice(-6)}` : '项目对话'))
    targetId = (await createUniqueCustomGroup(ctx, bindingsStore, name, opts?.creator)).id
    if (chat) await bindingsStore.upsertChat({ ...chat, groupId: targetId })
  }
  const grp = ctx.agentGroups.list().find(g => g.id === targetId)
  const titlePrefix = chat?.chatType === 'p2p' ? '平台主助理' : (chat?.chatLabel ?? grp?.name ?? '对话')
  return ensureLatestUnarchivedSessionInGroup(ctx, {
    groupId: targetId,
    titlePrefix,
    ...(opts?.cwd ? { cwd: opts.cwd } : {}),
  })
}

async function resolveProjectInput(
  body: Record<string, unknown>,
  modelLaunchStore: ModelLaunchViewStore,
): Promise<ProjectIdentity | undefined> {
  const src = isRec(body.project) ? body.project : body
  if (str(src.model) && str(src.hardware)) {
    return normalizeProjectIdentity({
      model: str(src.model),
      version: str(src.version) || 'default',
      hardware: str(src.hardware),
    })
  }
  const key = str(body.projectKey)
  if (!key) return undefined
  const metaMap = await modelLaunchStore.listGroupMetadata()
  const hit = Object.values(metaMap).find(m => buildProjectKey(m).toLowerCase() === key.toLowerCase())
  if (hit) return { model: hit.model, version: hit.version, hardware: hit.hardware }
  const parts = key.split('|').map(p => p.trim())
  const p0 = parts[0]
  const p2 = parts[2]
  if (parts.length === 3 && p0 && p2) {
    return normalizeProjectIdentity({ model: p0, version: parts[1] || 'default', hardware: p2 })
  }
  return undefined
}

export function registerProjectRoutes(
  ctx: Context,
  deps: {
    readonly modelLaunchStore: ModelLaunchViewStore
    readonly bindingsStore: ProjectBindingsStore
    readonly contextService: ProjectContextService
    readonly supervisor: ProjectSupervisor
    readonly avatarCache: ActorAvatarCache
  },
): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    auth: 'required',
    path: PERSONAL_PROJECT_BASE_PATH,
    handler: async (req, res, peer) => {
      const url = new URL(req.url ?? '', 'http://localhost')
      const sub = url.pathname.slice(PERSONAL_PROJECT_BASE_PATH.length)
      const webBase = baseUrl()

      const allow = (methods: string): boolean => {
        if (methods.split(', ').includes(req.method ?? '')) return true
        res.setHeader('allow', methods)
        sendJson(res, 405, { code: 'method-not-allowed' })
        return false
      }
      const owner = (): boolean => {
        if (peer?.principal.kind === 'owner') return true
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return false
      }
      const promptQueued = (sessionId: SessionId, prefix: string, text: string, sender?: string) => (
        ctx.sessionController.prompt(
          {
            requestId: brandString<SessionRequestId>(`${prefix}-${randomUUID()}`),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
            clientTimeZone: 'Asia/Shanghai',
            ...(sender ? { sender } : {}),
          },
          new AbortController().signal,
        )
      )
      const resolveGroupId = async (sel: ScopeSelectorInput): Promise<string | undefined> => {
        if (sel.groupId) return sel.groupId
        if (sel.sessionId) return ctx.agentGroups.groupOf(brandString<SessionId>(sel.sessionId))?.id
        if (sel.chatId) return (await deps.bindingsStore.getChatById(sel.chatId))?.groupId
        return undefined
      }

      try {
        // 1) GET /map & /context
        if (sub === '/map' || sub === '/context') {
          if (!allow('GET')) return
          const sel = parseSelectorQuery(url.searchParams)
          if (url.searchParams.get('all') === '1' || !hasSelector(sel)) {
            const [projects, chats] = await Promise.all([
              deps.contextService.listActiveProjects(),
              deps.bindingsStore.listChats(),
            ])
            sendJson(res, 200, { projects, chats })
            return
          }
          const map = await deps.contextService.buildScopeSnapshot(sel)
          if (!map) {
            sendJson(res, 404, { code: 'not-found', message: 'scope not found' })
            return
          }
          if (url.searchParams.get('format')?.trim() === 'markdown') {
            const [messages, activeProjects] = await Promise.all([
              deps.contextService.collectHumanMessages(map, { limit: DEFAULT_HUMAN_MESSAGE_LIMIT }),
              map.project ? Promise.resolve(undefined) : deps.contextService.listActiveProjects(),
            ])
            const markdown = renderScopeContextMarkdown(
              map,
              messages,
              activeProjects ? { activeProjects } : undefined,
            )
            sendJson(res, 200, { map, markdown })
            return
          }
          sendJson(res, 200, { map })
          return
        }

        // 2) GET /human-messages & /messages
        if (sub === '/human-messages' || sub === '/messages') {
          if (!allow('GET')) return
          const map = await deps.contextService.buildScopeSnapshot(parseSelectorQuery(url.searchParams))
          if (!map) {
            sendJson(res, 404, { code: 'not-found', message: 'scope not found' })
            return
          }
          const rawLim = Number(url.searchParams.get('limit') ?? DEFAULT_HUMAN_MESSAGE_LIMIT)
          const limit = Number.isFinite(rawLim) && rawLim > 0
            ? Math.min(Math.trunc(rawLim), MAX_HUMAN_MESSAGE_LIMIT)
            : DEFAULT_HUMAN_MESSAGE_LIMIT
          const rawBefore = url.searchParams.get('before')
          const beforeMs = rawBefore && Number.isFinite(Number(rawBefore)) ? Number(rawBefore) : undefined
          const messages = await deps.contextService.collectHumanMessages(map, {
            limit,
            ...(beforeMs !== undefined ? { beforeMs } : {}),
            includeFeishu: url.searchParams.get('includeFeishu') !== 'false',
          })
          sendJson(res, 200, {
            scopeKey: map.scopeKey,
            projectKey: map.projectKey ?? null,
            project: map.project ?? null,
            limit,
            count: messages.length,
            messages,
          })
          return
        }

        // 3) GET /session-digest
        if (sub === '/session-digest') {
          if (!allow('GET')) return
          const sid = url.searchParams.get('sessionId')?.trim() || ''
          if (!sid) {
            sendJson(res, 400, { code: 'bad-request', message: 'sessionId is required' })
            return
          }
          const rawMax = Number(url.searchParams.get('maxTurns') ?? 10)
          const maxTurns = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(Math.trunc(rawMax), 50) : 10
          const digest = await deps.contextService.readSessionDigest(sid, { maxTurns })
          sendJson(res, digest ? 200 : 404, digest ? { digest } : { code: 'not-found', message: `session '${sid}' not found` })
          return
        }

        // 4) POST /route-chat
        if (sub === '/route-chat') {
          if (!allow('POST') || !owner()) return
          const body = await readBody(req)
          if (!body) {
            sendJson(res, 400, { code: 'bad-request', message: 'JSON object body required' })
            return
          }
          const chatType = str(body.chatType) === 'p2p' ? 'p2p' : 'group'
          const bmxSid = str(body.botmuxSessionId) || undefined
          const chatId = str(body.chatId)
            || (chatType === 'p2p' ? 'p2p:default' : (bmxSid ? `bmx:${bmxSid}` : 'default'))
          const chatLabel = str(body.chatLabel) || undefined
          const larkAppId = str(body.larkAppId) || undefined
          const cwd = str(body.cwd) || undefined
          const sender = await deps.avatarCache.resolveActorId(str(body.sender) || undefined)

          let existing = await deps.bindingsStore.getChatById(chatId)
          if (!existing && chatType === 'p2p') {
            existing = (await deps.bindingsStore.listChats()).find(c => c.chatType === 'p2p')
          }
          let groupId = existing?.groupId
          if (!groupId || !ctx.agentGroups.list().some(g => g.id === groupId)) {
            const groupName = chatType === 'p2p'
              ? (chatLabel ?? existing?.chatLabel ?? '平台主助理')
              : (chatLabel ?? existing?.chatLabel ?? `飞书群 · ${chatId.slice(-6)}`)
            groupId = (await createUniqueCustomGroup(ctx, deps.bindingsStore, groupName, sender)).id
          }
          const resolvedLabel = chatLabel ?? existing?.chatLabel
          const link = await deps.bindingsStore.upsertChat({
            chatId,
            groupId,
            chatType,
            ...(resolvedLabel ? { chatLabel: resolvedLabel } : {}),
            ...(larkAppId ? { larkAppId } : {}),
            ...(bmxSid ? { botmuxSessionId: bmxSid } : {}),
          })
          const routed = await ensureLatestUnarchivedSessionInGroup(ctx, {
            groupId: link.groupId,
            titlePrefix: chatType === 'p2p' ? '平台主助理' : (link.chatLabel ?? '群聊对话'),
            ...(cwd ? { cwd } : {}),
          })
          const meta = (await deps.modelLaunchStore.listGroupMetadata())[link.groupId]
          const project: ProjectIdentity | null = meta
            ? { model: meta.model, version: meta.version, hardware: meta.hardware }
            : null
          const webUrl = buildSessionWebUrl(
            webBase,
            routed.dshSessionId,
            routed.groupId,
            project ? { template: 'modellaunch' } : undefined,
          )
          sendJson(res, 200, {
            dshSessionId: routed.dshSessionId,
            groupId: routed.groupId,
            isNew: routed.isNew,
            chatId: link.chatId,
            ...(link.chatLabel ? { chatLabel: link.chatLabel } : {}),
            projectKey: project ? buildProjectKey(project) : null,
            project,
            webUrl,
          })
          return
        }

        // 5) POST /dispatch
        if (sub === '/dispatch') {
          if (!allow('POST') || !owner()) return
          const body = await readBody(req)
          const prompt = body ? str(body.prompt) : ''
          if (!body || !prompt) {
            sendJson(res, 400, { code: 'bad-request', message: 'prompt is required' })
            return
          }
          const title = str(body.title)
          const cwd = str(body.cwd) || undefined
          const fromSid = str(body.fromSessionId) || undefined
          let sender = await deps.avatarCache.resolveActorId(str(body.sender) || undefined)
          let creator = await deps.avatarCache.resolveActorId(str(body.creator) || undefined) ?? sender
          if (!creator && fromSid) {
            creator = await deps.avatarCache.resolveActorId(
              ctx.agentGroups.groupOf(brandString<SessionId>(fromSid))?.creator,
            )
          }
          sender ??= creator

          let targetSid: SessionId
          let groupId: string | undefined
          let groupName: string | undefined
          if (str(body.sessionId)) {
            targetSid = brandString<SessionId>(str(body.sessionId))
            const g = ctx.agentGroups.groupOf(targetSid)
            groupId = g?.id
            groupName = g?.name
          } else {
            const explicitGid = str(body.targetGroupId)
            let group = explicitGid ? ctx.agentGroups.list().find(g => g.id === explicitGid) : undefined
            if (explicitGid && !group) {
              sendJson(res, 404, { code: 'not-found', message: `targetGroupId '${explicitGid}' not found` })
              return
            }
            if (!group) {
              const sel = parseSelectorQuery(body)
              const project = (await resolveProjectInput(body, deps.modelLaunchStore))
                ?? (hasSelector(sel) ? (await deps.contextService.buildScopeSnapshot(sel))?.project : undefined)
              const gName = str(body.newGroupName) || title || (project ? `${project.model} 任务` : '工作组')
              group = await createUniqueCustomGroup(ctx, deps.bindingsStore, gName, creator)
              if (project) await deps.modelLaunchStore.setManualOverride(group.id, project)
            }
            const ws = await resolveWorkspace(ctx, cwd)
            const created = ws
              ? await ctx.sessionController.create({ workspaceId: ws.id })
              : await ctx.sessionController.create({ cwd: cwd ?? join(homedir(), 'gitlab', 'ark_all') })
            targetSid = created.sessionId
            await ctx.agentGroups.addSession(group.id, targetSid)
            if (title) await ctx.sessionController.rename({ sessionId: targetSid, title }).catch(() => {})
            groupId = group.id
            groupName = group.name
          }

          await promptQueued(targetSid, 'proj-dispatch', prompt, sender)
          const meta = groupId ? (await deps.modelLaunchStore.listGroupMetadata())[groupId] : undefined
          const webUrl = buildSessionWebUrl(webBase, targetSid, groupId, meta ? { template: 'modellaunch' } : undefined)
          const label = title || groupName || '工作会话'
          sendJson(res, 200, {
            ok: true,
            ...(groupId ? { groupId } : {}),
            ...(groupName ? { groupName } : {}),
            sessionId: targetSid,
            webUrl,
            markdownLink: `[打开工作会话：${label}](${webUrl})`,
          })
          return
        }

        // 6) POST /answer-question（三级解锁）
        if (sub === '/answer-question') {
          if (!allow('POST') || !owner()) return
          const body = await readBody(req)
          const rawSid = body ? str(body.sessionId) : ''
          if (!body || !rawSid) {
            sendJson(res, 400, { code: 'bad-request', message: 'sessionId is required' })
            return
          }
          const sessionId = brandString<SessionId>(rawSid)
          const callId = str(body.callId)
          const textFallback = str(body.textFallback)
          const sender = await deps.avatarCache.resolveActorId(str(body.sender) || undefined)
          const answers: AskUserQuestionAnswerItem[] = (Array.isArray(body.answers) ? body.answers : [])
            .filter((i): i is Record<string, unknown> => isRec(i) && typeof i.id === 'string')
            .map(i => ({
              id: String(i.id),
              selected: Array.isArray(i.selected)
                ? i.selected.filter((s): s is string => typeof s === 'string')
                : [],
              ...(typeof i.custom === 'string' && i.custom.trim() ? { custom: i.custom.trim() } : {}),
            }))

          const blk = deps.contextService.answerBlockingQuestion(rawSid, {
            ...(callId ? { callId } : {}),
            ...(answers.length ? { answers } : {}),
            ...(textFallback ? { textFallback } : {}),
          })
          if (blk.resolved) {
            sendJson(res, 200, {
              ok: true,
              method: 'blocking-question.resolve',
              sessionId,
              ...(blk.callId ? { callId: blk.callId } : {}),
            })
            return
          }
          if (blk.error) {
            sendJson(res, 400, { code: 'bad-request', message: blk.error })
            return
          }

          const uq = ctx.get('userQuestions')
          if (uq && callId && answers.length) {
            const resolved = await ctx.sessionController.resolveAgent(sessionId)
            if ('agent' in resolved) {
              try {
                if (uq.answer(resolved.agent, brandString<ToolCallId>(callId), { answers })) {
                  sendJson(res, 200, { ok: true, method: 'userQuestions.answer', sessionId, callId })
                  return
                }
              } catch (err) {
                if (!textFallback) {
                  sendJson(res, 400, { code: 'bad-request', message: String(err) })
                  return
                }
              }
            }
          }

          let promptText = textFallback
          if (!promptText && answers.length > 0) {
            const lines = [
              '关于刚才的确认问题，人工已回复：',
              ...answers.map((a) => {
                const vals = [...a.selected, ...(a.custom ? [a.custom] : [])]
                return `- ${a.id}: ${vals.join('、') || '(空)'}`
              }),
            ]
            promptText = lines.join('\n')
          }
          if (!promptText) {
            sendJson(res, 400, { code: 'bad-request', message: 'answers or textFallback is required' })
            return
          }
          await promptQueued(sessionId, 'proj-answer', promptText, sender)
          sendJson(res, 200, {
            ok: true,
            method: 'sessionController.prompt',
            sessionId,
            ...(callId ? { callId } : {}),
          })
          return
        }

        // 7) GET/POST/DELETE /bindings & /chats
        if (sub === '/bindings' || sub === '/chats') {
          if (!allow('GET, POST, DELETE')) return
          if (req.method === 'GET') {
            const [chats, metaMap] = await Promise.all([
              deps.bindingsStore.listChats(),
              deps.modelLaunchStore.listGroupMetadata(),
            ])
            const bindings = chats.flatMap((c) => {
              const meta = metaMap[c.groupId]
              if (!meta) return []
              const project: ProjectIdentity = { model: meta.model, version: meta.version, hardware: meta.hardware }
              return [{ ...c, projectKey: buildProjectKey(project), project }]
            })
            sendJson(res, 200, { chats, bindings })
            return
          }
          if (!owner()) return
          if (req.method === 'DELETE') {
            const gid = await resolveGroupId(parseSelectorQuery(url.searchParams))
            if (!gid) {
              sendJson(res, 400, { code: 'bad-request', message: 'chatId or groupId is required' })
              return
            }
            await deps.modelLaunchStore.clearOverride(gid)
            sendJson(res, 200, { ok: true, removed: true, groupId: gid })
            return
          }

          const body = await readBody(req)
          if (!body) {
            sendJson(res, 400, { code: 'bad-request', message: 'JSON object body required' })
            return
          }
          const action = str(body.action) || 'bind'
          if (action === 'label') {
            const chat = await deps.bindingsStore.updateChatLabel(str(body.chatId), str(body.chatLabel) || str(body.label))
            sendJson(res, chat ? 200 : 404, chat ? { ok: true, chat } : { code: 'not-found', message: 'chat not found or label empty' })
            return
          }
          if (action === 'unbind') {
            const targets = new Set<string>()
            const gid = await resolveGroupId(parseSelectorQuery(body))
            if (gid) targets.add(gid)
            const keyFilter = str(body.projectKey).toLowerCase()
            if (targets.size === 0 && keyFilter) {
              const [chats, metaMap] = await Promise.all([
                deps.bindingsStore.listChats(),
                deps.modelLaunchStore.listGroupMetadata(),
              ])
              for (const c of chats) {
                const m = metaMap[c.groupId]
                if (m && buildProjectKey(m).toLowerCase() === keyFilter) targets.add(c.groupId)
              }
            }
            for (const g of targets) await deps.modelLaunchStore.clearOverride(g)
            sendJson(res, 200, { ok: true, removed: targets.size > 0, groupIds: [...targets] })
            return
          }

          const project = await resolveProjectInput(body, deps.modelLaunchStore)
          const chatId = str(body.chatId)
          const explicitGid = str(body.groupId)
          if (!project || (!chatId && !explicitGid)) {
            sendJson(res, 400, { code: 'bad-request', message: 'project and chatId/groupId are required' })
            return
          }
          let chat = chatId ? await deps.bindingsStore.getChatById(chatId) : undefined
          let groupId = explicitGid || chat?.groupId
          if (!groupId || !ctx.agentGroups.list().some(g => g.id === groupId)) {
            const gName = str(body.chatLabel) || chat?.chatLabel || `${project.model} · 项目群`
            groupId = (await createUniqueCustomGroup(ctx, deps.bindingsStore, gName, str(body.creator) || undefined)).id
          }
          if (chatId) {
            chat = await deps.bindingsStore.upsertChat({
              chatId,
              groupId,
              chatType: chat?.chatType ?? 'group',
              ...(str(body.chatLabel) ? { chatLabel: str(body.chatLabel) } : {}),
              ...(str(body.larkAppId) ? { larkAppId: str(body.larkAppId) } : {}),
              ...(str(body.botmuxSessionId) ? { botmuxSessionId: str(body.botmuxSessionId) } : {}),
            })
          }
          await deps.modelLaunchStore.setManualOverride(groupId, project)
          sendJson(res, 200, {
            ok: true,
            groupId,
            ...(chat ? { chat } : {}),
            projectKey: buildProjectKey(project),
            project,
          })
          return
        }

        // 8) GET/POST /followups & /reminders
        if (sub === '/followups' || sub === '/reminders') {
          if (!allow('GET, POST')) return
          if (req.method === 'GET') {
            const sel = parseSelectorQuery(url.searchParams)
            const rawSt = url.searchParams.get('status')?.trim()
            const status = rawSt === 'open' || rawSt === 'done' ? rawSt : undefined
            const groupId = await resolveGroupId(sel)
            const reminders = await deps.bindingsStore.listReminders({
              ...(groupId ? { groupId } : {}),
              ...(sel.chatId && !groupId ? { chatId: sel.chatId } : {}),
              ...(status ? { status } : {}),
            })
            sendJson(res, 200, { reminders, followups: reminders })
            return
          }
          if (!owner()) return
          const body = await readBody(req)
          if (!body) {
            sendJson(res, 400, { code: 'bad-request', message: 'JSON object body required' })
            return
          }
          if ((str(body.action) || 'add') === 'done') {
            const r = await deps.bindingsStore.completeReminder(str(body.id))
            sendJson(res, r ? 200 : 404, r ? { ok: true, reminder: r, followup: r } : { code: 'not-found', message: 'reminder not found' })
            return
          }
          const sel = parseSelectorQuery(body)
          const groupId = await resolveGroupId(sel)
          const chatId = sel.chatId ?? (groupId ? (await deps.bindingsStore.getChatByGroupId(groupId))?.chatId : undefined)
          let dueAt = 0
          if (typeof body.dueAt === 'number') dueAt = body.dueAt
          else if (typeof body.dueAt === 'string' && body.dueAt.trim()) dueAt = Date.parse(body.dueAt.trim())
          else if (typeof body.inMinutes === 'number') dueAt = Date.now() + body.inMinutes * 60_000
          if (!groupId || !str(body.title) || !Number.isFinite(dueAt) || dueAt <= 0) {
            sendJson(res, 400, {
              code: 'bad-request',
              message: 'groupId/sessionId/chatId, title, and valid dueAt/inMinutes are required',
            })
            return
          }
          const r = await deps.bindingsStore.addReminder({
            groupId,
            ...(chatId ? { chatId } : {}),
            title: str(body.title),
            ...(str(body.note) ? { note: str(body.note) } : {}),
            ...(str(body.owner) ? { owner: str(body.owner) } : {}),
            dueAt,
          })
          sendJson(res, 200, { ok: true, reminder: r, followup: r })
          return
        }

        // 9) GET /supervisor/status & POST /supervisor/check
        if (sub === '/supervisor/status') {
          if (allow('GET')) sendJson(res, 200, { status: deps.supervisor.getStatus() })
          return
        }
        if (sub === '/supervisor/check') {
          if (!allow('POST') || !owner()) return
          const body = (await readBody(req)) ?? {}
          const report = await deps.supervisor.runPatrolOnce({
            ...(str(body.groupId) ? { groupId: str(body.groupId) } : {}),
            ...(str(body.chatId) ? { chatId: str(body.chatId) } : {}),
            dryRun: body.dryRun === true,
          })
          sendJson(res, 200, { ok: true, report })
          return
        }

        sendJson(res, 404, { code: 'not-found', message: `unknown project endpoint: ${url.pathname}` })
      } catch (err) {
        sendJson(res, 500, { code: 'internal', message: err instanceof Error ? err.message : String(err) })
      }
    },
  }), `personal: ${PERSONAL_PROJECT_BASE_PATH}/*`)
}
