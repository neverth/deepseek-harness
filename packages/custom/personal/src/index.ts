/**
 * 个人外挂插件 Host 侧入口。
 *
 * 将原本侵入 `session-controller` / `workspace-controller` 的个人能力抽离为独立 HTTP 路由：
 * - POST `/api/personal/refresh-title`：按 sessionId 激活/复用会话并调用 `ctx.sessionTitle.refresh()`
 * - POST `/api/personal/view-snapshot`：校验并持久化侧边栏分组视图快照
 * - GET/POST `/api/personal/model-launch-view`：聚合「模型上线」视图元数据（自动扫 `.tmp/<dirName>` + 人工覆盖）与飞书用户资料
 * - GET `/api/personal/actor-avatar/<actor>`：同源返回磁盘缓存的 72×72 飞书用户头像 PNG
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-agent-groups'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-user-questions'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-workspace'
import { ActorAvatarCache, sanitizeActorId } from './actor-avatars.ts'
import { ModelLaunchViewStore } from './model-launch-store.ts'
import { ProjectBindingsStore } from './project-bindings.ts'
import { ProjectContextService } from './project-context.ts'
import { ensureGroupSession, registerProjectRoutes } from './project-router.ts'
import { ProjectSupervisor } from './project-supervisor.ts'
import {
  PERSONAL_ACTOR_AVATAR_PATH,
  PERSONAL_MODEL_LAUNCH_VIEW_PATH,
  PERSONAL_REFRESH_TITLE_PATH,
  PERSONAL_VIEW_SNAPSHOT_PATH,
  type PersonalModelLaunchViewResponse,
} from './shared.ts'
import { WorkspaceViewStore } from './view-store.ts'

export type * from './shared.ts'
export { ActorAvatarCache, sanitizeActorId } from './actor-avatars.ts'
export {
  normalizeHardwareList,
  normalizeHardwareToken,
  normalizeModelName,
  probeGroupDirMtime,
  scanGroupDirForModelLaunch,
} from './model-launch-scanner.ts'
export { ModelLaunchViewStore, personalModelLaunchDomain } from './model-launch-store.ts'
export {
  buildProjectKey,
  formatProjectLabel,
  normalizeProjectIdentity,
  parseCustomGroupNumber,
  personalProjectBindingsDomain,
  ProjectBindingsStore,
  stripBotmuxSessionPrefix,
} from './project-bindings.ts'
export {
  buildSessionWebUrl,
  DEFAULT_HUMAN_MESSAGE_LIMIT,
  detectFeishuMentionsBot,
  MAX_ASSISTANT_EXCERPT_CHARS,
  MAX_HUMAN_MESSAGE_LIMIT,
  MAX_SINGLE_MESSAGE_CHARS,
  mergeAndDedupeHumanMessages,
  parseDshUserMessageText,
  PROJECT_CONTEXT_NAME,
  ProjectContextService,
  renderScopeContextMarkdown,
  renderStaticCoordinateContext,
} from './project-context.ts'
export {
  createUniqueCustomGroup,
  ensureGroupSession,
  ensureLatestUnarchivedSessionInGroup,
  parseSelectorQuery,
  registerProjectRoutes,
} from './project-router.ts'
export { ProjectSupervisor } from './project-supervisor.ts'
export { WorkspaceViewStore, workspaceViewDomain } from './view-store.ts'

/** Cordis 插件名称。 */
export const name = 'personal'
/** 依赖核心 Host 服务（userQuestions 在路由层通过 ctx.get 按需读取，避免阻塞启动）。 */
export const inject = [
  'webServer',
  'sessionController',
  'storageDomain',
  'agentGroups',
  'workspaceRegistry',
  'systemPrompt',
  'sessions',
  'sessionQuery',
]

const MAX_BODY_BYTES = 2 * 1024 * 1024

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) throw new Error('body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return JSON.parse(text)
}

function collectQueryActors(reqUrl: string, groupCreators: readonly (string | undefined)[]): string[] {
  const set = new Set<string>()
  for (const creator of groupCreators) {
    if (creator !== undefined && creator !== '') set.add(creator)
  }
  try {
    const parsed = new URL(reqUrl, 'http://localhost')
    const raw = parsed.searchParams.get('actors') ?? ''
    for (const part of raw.split(',')) {
      const cleaned = sanitizeActorId(part)
      if (cleaned !== undefined) set.add(cleaned)
    }
  } catch {
    // 非法查询串时仅使用分组 creator 集合。
  }
  return [...set]
}

/**
 * 挂载个人插件的 Host HTTP 路由、视图备份与模型上线视图存储。
 * @param ctx - Host Cordis 上下文。
 */
export function apply(ctx: Context): void {
  const viewStore = new WorkspaceViewStore(ctx)
  const modelLaunchStore = new ModelLaunchViewStore(ctx)
  const avatarCache = new ActorAvatarCache()
  const bindingsStore = new ProjectBindingsStore(ctx, modelLaunchStore)
  const contextService = new ProjectContextService(ctx, modelLaunchStore, bindingsStore, avatarCache)
  contextService.registerPromptInjection()
  contextService.registerBlockingQuestionInterceptor()
  const supervisor = new ProjectSupervisor(
    ctx,
    modelLaunchStore,
    bindingsStore,
    contextService,
    (groupId, chat) => ensureGroupSession(ctx, bindingsStore, groupId, chat),
  )
  registerProjectRoutes(ctx, {
    modelLaunchStore,
    bindingsStore,
    contextService,
    supervisor,
    avatarCache,
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: PERSONAL_REFRESH_TITLE_PATH,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        sendJson(res, 405, { code: 'method-not-allowed', message: 'POST required' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'invalid JSON body' })
        return
      }
      const rawId = typeof body === 'object' && body !== null && 'sessionId' in body
        ? (body as { sessionId?: unknown }).sessionId
        : undefined
      if (typeof rawId !== 'string' || rawId.length === 0) {
        sendJson(res, 400, { code: 'bad-request', message: 'sessionId is required' })
        return
      }
      const titles = ctx.get('sessionTitle')
      if (titles === undefined) {
        sendJson(res, 503, { code: 'unavailable', message: 'session-title service is not mounted' })
        return
      }
      const sessionId = brandString<SessionId>(rawId)
      const resolved = await ctx.sessionController.resolveAgent(sessionId)
      if ('error' in resolved) {
        sendJson(res, 404, { code: 'not-found', message: resolved.error.message })
        return
      }
      try {
        const accepted = await titles.refresh(resolved.agent.session)
        if (accepted === undefined) {
          sendJson(res, 200, { accepted: false })
          return
        }
        sendJson(res, 200, { accepted: true, title: accepted.title, seq: accepted.eventSeq })
      } catch (error) {
        sendJson(res, 500, { code: 'internal', message: String(error) })
      }
    },
  }), `personal: POST ${PERSONAL_REFRESH_TITLE_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: PERSONAL_VIEW_SNAPSHOT_PATH,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        sendJson(res, 405, { code: 'method-not-allowed', message: 'POST required' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'invalid JSON body' })
        return
      }
      const doc = typeof body === 'object' && body !== null && 'document' in body
        ? (body as { document?: unknown }).document
        : undefined
      try {
        const snapshot = await viewStore.record(doc)
        sendJson(res, 200, { saved: snapshot !== undefined, takenAt: snapshot?.takenAt })
      } catch (error) {
        sendJson(res, 400, { code: 'bad-request', message: String(error) })
      }
    },
  }), `personal: POST ${PERSONAL_VIEW_SNAPSHOT_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: PERSONAL_MODEL_LAUNCH_VIEW_PATH,
    handler: async (req, res, peer) => {
      if (req.method === 'GET') {
        try {
          const groups = await modelLaunchStore.listGroupMetadata()
          const actorsList = collectQueryActors(
            req.url ?? '',
            ctx.agentGroups.list().map(g => g.creator),
          )
          const actors = await avatarCache.getProfiles(actorsList)
          const payload: PersonalModelLaunchViewResponse = { groups, actors }
          sendJson(res, 200, payload)
        } catch (error) {
          sendJson(res, 500, { code: 'internal', message: String(error) })
        }
        return
      }

      if (req.method !== 'POST') {
        res.setHeader('allow', 'GET, POST')
        sendJson(res, 405, { code: 'method-not-allowed', message: 'GET or POST required' })
        return
      }
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch {
        sendJson(res, 400, { code: 'bad-request', message: 'invalid JSON body' })
        return
      }
      if (typeof body !== 'object' || body === null) {
        sendJson(res, 400, { code: 'bad-request', message: 'JSON object body required' })
        return
      }
      const record = body as {
        groupId?: unknown
        action?: unknown
        model?: unknown
        version?: unknown
        hardware?: unknown
      }
      const groupId = typeof record.groupId === 'string' ? record.groupId.trim() : ''
      if (groupId === '') {
        sendJson(res, 400, { code: 'bad-request', message: 'groupId is required' })
        return
      }
      const action = typeof record.action === 'string' ? record.action : 'set'
      try {
        if (action === 'reset') {
          await modelLaunchStore.clearOverride(groupId)
        } else if (action === 'hide') {
          await modelLaunchStore.hideGroup(groupId)
        } else if (action === 'set') {
          const model = typeof record.model === 'string' ? record.model : ''
          const version = typeof record.version === 'string' ? record.version : ''
          const hardware = typeof record.hardware === 'string' ? record.hardware : ''
          await modelLaunchStore.setManualOverride(groupId, { model, version, hardware })
        } else {
          sendJson(res, 400, { code: 'bad-request', message: `unsupported action: ${action}` })
          return
        }
        const groups = await modelLaunchStore.listGroupMetadata()
        const actorsList = collectQueryActors(
          req.url ?? '',
          ctx.agentGroups.list().map(g => g.creator),
        )
        const actors = await avatarCache.getProfiles(actorsList)
        sendJson(res, 200, { groups, actors } satisfies PersonalModelLaunchViewResponse)
      } catch (error) {
        sendJson(res, 400, { code: 'bad-request', message: String(error) })
      }
    },
  }), `personal: GET/POST ${PERSONAL_MODEL_LAUNCH_VIEW_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    auth: 'required',
    path: PERSONAL_ACTOR_AVATAR_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET')
        res.statusCode = 405
        res.end()
        return
      }
      const pathname = new URL(req.url ?? '', 'http://localhost').pathname
      const prefix = `${PERSONAL_ACTOR_AVATAR_PATH}/`
      if (!pathname.startsWith(prefix)) {
        res.statusCode = 404
        res.end()
        return
      }
      const encoded = pathname.slice(prefix.length)
      let actorRaw: string
      try {
        actorRaw = decodeURIComponent(encoded)
      } catch {
        res.statusCode = 400
        res.end()
        return
      }
      const actor = sanitizeActorId(actorRaw)
      if (actor === undefined) {
        res.statusCode = 400
        res.end()
        return
      }
      const png = await avatarCache.readAvatarPng(actor)
      if (png === undefined) {
        res.statusCode = 404
        res.setHeader('cache-control', 'private, max-age=300')
        res.end()
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'image/png')
      res.setHeader('content-length', String(png.length))
      res.setHeader('cache-control', 'private, max-age=3600')
      res.end(png)
    },
  }), `personal: GET ${PERSONAL_ACTOR_AVATAR_PATH}/*`)
}
