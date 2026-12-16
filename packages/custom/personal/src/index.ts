/**
 * 个人外挂插件 Host 侧入口。
 *
 * 将原本侵入 `session-controller` / `workspace-controller` 的个人能力抽离为独立 HTTP 路由：
 * - POST `/api/personal/refresh-title`：按 sessionId 激活/复用会话并调用 `ctx.sessionTitle.refresh()`
 * - POST `/api/personal/view-snapshot`：校验并持久化侧边栏分组视图快照
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-title'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { PERSONAL_REFRESH_TITLE_PATH, PERSONAL_VIEW_SNAPSHOT_PATH } from './shared.ts'
import { WorkspaceViewStore } from './view-store.ts'

export type * from './shared.ts'
export { WorkspaceViewStore, workspaceViewDomain } from './view-store.ts'

/** Cordis 插件名称。 */
export const name = 'personal'
/** 依赖 webServer、sessionController 与 storageDomain。 */
export const inject = ['webServer', 'sessionController', 'storageDomain']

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

/**
 * 挂载个人插件的 Host HTTP 路由与视图备份存储。
 * @param ctx - Host Cordis 上下文。
 */
export function apply(ctx: Context): void {
  const viewStore = new WorkspaceViewStore(ctx)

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
}
