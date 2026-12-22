/**
 * dsh-web 极简客户端：封装动态路由 `/api/personal/project/route-chat`、HTTP RPC 与 `/api/remote.mux` WS 流。
 *
 * - 零外部依赖，直接使用 Node 24 原生 `fetch` 与 `WebSocket`；
 * - 支持从 `$DSH_WEB_LOG` 末行 `?token=` 自动换取 `dsh-auth-<hash>` cookie；
 * - 遇到 401/403 或 WS 异常断开时自动刷新 cookie 并重连，绝不泄露密钥到日志。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_BASE_URL = 'http://10.37.242.122:3096'
const DEFAULT_LOG_PATH = join(homedir(), '.mine', 'logs', 'dsh-web-3096.out.log')

/** 从 dsh-web 启动日志末行提取最近一次启动 URL（可能含 `?token=...`）。 */
export function readLatestAuthUrl(logPath) {
  if (!logPath || !existsSync(logPath)) return null
  try {
    const lines = readFileSync(logPath, 'utf8').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const match = lines[i].match(/https?:\/\/\S+/)
      if (match) return match[0]
    }
  } catch {
    // 忽略日志不可读情况，由调用方按无 cookie 模式回退。
  }
  return null
}

function extractCookiePair(headers) {
  const getSetCookie = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  const candidates = getSetCookie.length > 0 ? getSetCookie : [headers.get('set-cookie')].filter(Boolean)
  for (const raw of candidates) {
    const pair = String(raw).split(';', 1)[0]?.trim()
    if (pair && pair.includes('=')) return pair
  }
  return ''
}

export class DshWebClient {
  constructor(options = {}) {
    this.logPath = options.logPath ?? process.env.DSH_WEB_LOG?.trim() ?? DEFAULT_LOG_PATH
    this.explicitAuthUrl = options.authUrl ?? process.env.DSH_WEB_AUTH_URL?.trim() ?? ''
    this.explicitCookie = options.cookie ?? process.env.DSH_WEB_AUTH_COOKIE?.trim() ?? ''
    this.logger = options.logger ?? (() => {})

    const configuredBase = options.baseUrl ?? process.env.DSH_WEB_URL?.trim() ?? ''
    if (configuredBase) {
      this.baseUrl = configuredBase.replace(/\/+$/, '')
    } else {
      const fromLog = this.explicitAuthUrl || readLatestAuthUrl(this.logPath)
      this.baseUrl = fromLog ? fromLog.split('?', 1)[0].replace(/\/+$/, '') : DEFAULT_BASE_URL
    }
    this.cookie = this.explicitCookie
    this.authInitialized = Boolean(this.explicitCookie)
  }

  /** 通过 `?token=` 交换新的 `dsh-auth-<hash>` cookie。 */
  async ensureCookie(force = false) {
    if (this.explicitCookie && !force) return this.explicitCookie
    if (this.authInitialized && !force) return this.cookie
    this.authInitialized = true

    const authUrl = this.explicitAuthUrl || readLatestAuthUrl(this.logPath)
    if (!authUrl || !authUrl.includes('?token=')) return this.cookie
    try {
      if (new URL(this.baseUrl).origin !== new URL(authUrl).origin) return this.cookie
    } catch {
      return this.cookie
    }

    try {
      const res = await fetch(authUrl, { method: 'GET', redirect: 'manual' })
      const pair = extractCookiePair(res.headers)
      if (pair) this.cookie = pair
    } catch (error) {
      this.logger(`[dsh-client] auth cookie exchange failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this.cookie
  }

  buildHeaders(extra = {}) {
    const headers = { Origin: this.baseUrl, ...extra }
    if (this.cookie) headers.Cookie = this.cookie
    return headers
  }

  /** 发起 JSON HTTP 请求，遇 401/403 自动刷新 cookie 重试一次。 */
  async requestJson(path, options = {}) {
    await this.ensureCookie(false)
    const method = options.method ?? 'GET'
    const timeoutMs = options.timeoutMs ?? 30000

    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const headers = this.buildHeaders(options.body !== undefined ? { 'Content-Type': 'application/json' } : {})
        const res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        })
        if ((res.status === 401 || res.status === 403) && attempt === 0 && !this.explicitCookie) {
          await this.ensureCookie(true)
          continue
        }
        const text = await res.text()
        let parsed
        try {
          parsed = text ? JSON.parse(text) : {}
        } catch {
          throw new Error(`dsh-web ${method} ${path} returned non-JSON (${res.status}): ${text.slice(0, 300)}`)
        }
        if (!res.ok) {
          const msg = parsed?.message || parsed?.error?.message || text.slice(0, 300)
          const err = new Error(`dsh-web ${method} ${path} failed (${res.status}): ${msg}`)
          err.status = res.status
          err.payload = parsed
          throw err
        }
        return parsed
      } finally {
        clearTimeout(timer)
      }
    }
    throw new Error(`dsh-web ${method} ${path} failed after auth retry`)
  }

  /** 调用 dsh-web 的 `/api/<namespace>/<method>` 远端 RPC。 */
  async rpc(method, args = {}, timeoutMs = 30000) {
    const data = await this.requestJson(`/api/${method}`, {
      method: 'POST',
      timeoutMs,
      body: {
        type: 'client-request',
        rpcId: `bmx-${randomUUID().slice(0, 12)}`,
        method,
        payload: { args },
      },
    })
    const result = data?.result
    if (!result || !result.ok) {
      const code = result?.error?.code ?? 'rpc/error'
      const message = result?.error?.message ?? JSON.stringify(result ?? data)
      const err = new Error(`DSH RPC ${method} failed (${code}): ${message}`)
      err.rpcCode = code
      err.rpcDetails = result?.error?.details
      throw err
    }
    return result.value
  }

  /** 动态向宿主查询/分配当前飞书群对应的最新未归档助理会话。 */
  routeChat(payload = {}) {
    const body = { ...payload }
    if (typeof body.chatLabel === 'string') {
      const trimmed = body.chatLabel.trim()
      if (trimmed) body.chatLabel = trimmed
      else delete body.chatLabel
    }
    return this.requestJson('/api/personal/project/route-chat', {
      method: 'POST',
      body,
    })
  }

  promptSession(request) {
    return this.rpc('session/prompt', { request })
  }

  cancelSession(sessionId) {
    return this.rpc('session/cancel', { request: { sessionId } })
  }

  selectModel(request) {
    return this.rpc('session/selectModel', { request })
  }

  getSessionProjections(sessionId) {
    return this.rpc('session/projections', { request: { sessionId } })
  }

  createStreamMux() {
    return new DshRemoteStreamMux(this)
  }

  sessionWebUrl(sessionId, groupId) {
    const u = new URL(this.baseUrl)
    if (groupId) u.searchParams.set('group', groupId)
    if (sessionId) u.searchParams.set('session', sessionId)
    return u.toString()
  }
}

/** `/api/remote.mux` WebSocket 多路复用流封装（自动连接、重连与恢复订阅）。 */
export class DshRemoteStreamMux {
  constructor(client) {
    this.client = client
    this.ws = null
    this.closed = false
    this.nextId = 0
    this.subscriptions = new Map()
    this.connectPromise = null
    this.reconnectTimer = null
  }

  wsUrl() {
    return `${this.client.baseUrl.replace(/^http/, 'ws')}/api/remote.mux`
  }

  async ensureConnected() {
    if (this.closed) throw new Error('DshRemoteStreamMux is closed')
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = (async () => {
      await this.client.ensureCookie(false)
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await this.openSocketOnce()
          return
        } catch (error) {
          if (attempt === 0 && !this.client.explicitCookie) {
            await this.client.ensureCookie(true)
            continue
          }
          throw error
        }
      }
    })()

    try {
      await this.connectPromise
    } finally {
      this.connectPromise = null
    }
  }

  openSocketOnce() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl(), { headers: this.client.buildHeaders() })
      let settled = false

      ws.addEventListener('open', () => {
        settled = true
        this.ws = ws
        for (const [streamId, sub] of this.subscriptions.entries()) {
          this.sendFrame({ type: 'open', streamId, endpoint: sub.endpoint, payload: sub.payload })
        }
        resolve()
      })

      ws.addEventListener('message', (ev) => {
        let frame
        try {
          frame = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
        } catch {
          return
        }
        const sub = this.subscriptions.get(frame?.streamId)
        if (!sub) return
        if (frame.type === 'item') {
          sub.onItem(frame.value)
        } else if (frame.type === 'error') {
          this.subscriptions.delete(frame.streamId)
          const err = new Error(`stream ${sub.endpoint} error (${frame.error?.code}): ${frame.error?.message}`)
          err.rpcCode = frame.error?.code
          sub.onError?.(err)
        } else if (frame.type === 'end') {
          this.subscriptions.delete(frame.streamId)
          sub.onEnd?.()
        }
      })

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true
          reject(new Error(`Failed to connect to ${this.wsUrl()}`))
        }
      })

      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null
        if (!settled) {
          settled = true
          reject(new Error(`WebSocket closed before open: ${this.wsUrl()}`))
          return
        }
        if (!this.closed && this.subscriptions.size > 0) this.scheduleReconnect()
      })
    })
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.closed) return
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.closed || this.subscriptions.size === 0) return
      try {
        await this.client.ensureCookie(true)
        await this.ensureConnected()
      } catch (error) {
        this.client.logger(`[dsh-mux] reconnect failed: ${error instanceof Error ? error.message : String(error)}`)
        this.scheduleReconnect()
      }
    }, 1000)
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
  }

  sendFrame(frame) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame))
    }
  }

  async subscribe(endpoint, args, handlers) {
    await this.ensureConnected()
    const streamId = `s-${++this.nextId}-${randomUUID().slice(0, 6)}`
    const payload = { args }
    this.subscriptions.set(streamId, { endpoint, payload, ...handlers })
    this.sendFrame({ type: 'open', streamId, endpoint, payload })
    return () => {
      if (!this.subscriptions.has(streamId)) return
      this.subscriptions.delete(streamId)
      this.sendFrame({ type: 'cancel', streamId })
    }
  }

  close() {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    for (const streamId of this.subscriptions.keys()) {
      this.sendFrame({ type: 'cancel', streamId })
    }
    this.subscriptions.clear()
    try { this.ws?.close() } catch {}
    this.ws = null
  }
}
