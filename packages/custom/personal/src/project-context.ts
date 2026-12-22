/**
 * 项目实时上下文共享服务：3 个不可替代的宿主硬原语。
 *
 * 1. 动静分离上下文注入：
 *    - `runtime-context`（`personal:project-context`）仅输出 ~250–350B 准静态坐标，未换绑时内容永不变动，保住 KV-Cache；
 *    - 动态分组状态、同行 AI 结论与外部人类原话迁至 `agent/pre-step`（纯增量 append-only、步数门控、压缩自愈、排除自回声）；
 * 2. 同行会话干净摘要 `readSessionDigest`（剥离冗长工具日志，仅留问答与工具名）；
 * 3. 前台阻塞 `ask_user_question` 协作式竞速拦截（飞书胜出时立刻 `uiAbort.abort()` 同步清网页卡片与黄点）。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, readdir, readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { AgentGroupRecord } from '@deepseek-ai/dsh-agent-groups'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  boundContextSummary,
  createUserMessage,
  type ContextFormed,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {
  AskUserQuestionAnswer,
  AskUserQuestionAnswerItem,
  AskUserQuestionItem,
} from '@deepseek-ai/dsh-user-questions'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import type { ActorAvatarCache } from './actor-avatars.ts'
import type { ModelLaunchViewStore } from './model-launch-store.ts'
import {
  buildProjectKey,
  formatProjectLabel,
  normalizeProjectIdentity,
  stripBotmuxSessionPrefix,
  type ProjectBindingsStore,
} from './project-bindings.ts'
import type { ChatGroupLink, ProjectIdentity } from './shared.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Project coordination baseline & delta context attribution.
     * @persistenceAttribution
     */
    'project-context': { kind: 'project-context' } & ContextFormed
  }
}

const execFileAsync = promisify(execFile)

export const PROJECT_CONTEXT_NAME = 'personal:project-context'
export const DEFAULT_HUMAN_MESSAGE_LIMIT = 40
export const MAX_HUMAN_MESSAGE_LIMIT = 200
export const MAX_SINGLE_MESSAGE_CHARS = 300
export const MAX_ASSISTANT_EXCERPT_CHARS = 160

const CHAT_SWR_MS = 6_000
const INJECT_TIMEOUT_MS = 3_500
const MAX_CACHE = 256
const MAX_SEEN_MSG_KEYS = 500
const CONTENT_DEDUPE_WINDOW_MS = 90_000

const INTERNAL_RE = /^\[系统感知[:：\]]/u
const LARK_META_RE = /\n*\[飞书元信息:\s*([^\]]+)\]\s*$/u
const LARK_MSG_RE = /\bmsg=(om_[A-Za-z0-9_]+)/u
const LARK_SENDER_RE = /发信人=([^|\]]+)/u
const FEISHU_URL_RE = /https?:\/\/[^\s"'<>)]+(?:feishu\.cn|larkoffice\.com)\/[^\s"'<>)]+/u

export type ProjectSessionStatus = 'running' | 'waiting_question' | 'idle'

export interface PendingQuestionSummary {
  readonly callId: string
  readonly state: 'open' | 'continued' | 'blocking'
  readonly openedAt?: number
  readonly questions: readonly {
    readonly id: string
    readonly question: string
    readonly options?: readonly string[]
  }[]
}

export interface LiveBlockingQuestion {
  readonly sessionId: string
  readonly callId: string
  readonly openedAt: number
  readonly questions: readonly AskUserQuestionItem[]
  resolve(answer: AskUserQuestionAnswer): void
  reject(reason: Error): void
}

export interface AssistantExcerpt {
  readonly text: string
  readonly timestamp: number
  readonly timeText: string
}

export interface GroupRunInfo {
  readonly tempRelDir: string
  readonly serviceId?: string
  readonly feishuReportUrl?: string
  readonly latestStage?: string
}

export interface ScopeSessionEntry {
  readonly sessionId: string
  readonly title?: string
  readonly status: ProjectSessionStatus
  readonly running: boolean
  readonly updatedAt: number
  readonly isCurrent: boolean
  readonly webUrl: string
  readonly pendingQuestions: readonly PendingQuestionSummary[]
  readonly latestAssistantExcerpt?: AssistantExcerpt
}

export interface ScopeGroupEntry {
  readonly groupId: string
  readonly name: string
  readonly isChatGroup: boolean
  readonly creator?: string
  readonly creatorName?: string
  readonly status: ProjectSessionStatus
  readonly dirName?: string
  readonly runInfo?: GroupRunInfo
  readonly latestSessionId?: string
  readonly latestSessionTitle?: string
  readonly sessions: readonly ScopeSessionEntry[]
}

export interface ScopeSnapshot {
  readonly scopeKey: string
  readonly projectKey?: string
  readonly project?: ProjectIdentity
  readonly currentSessionId?: string
  readonly currentGroupId?: string
  readonly currentGroupName?: string
  readonly chat?: ChatGroupLink
  readonly groups: readonly ScopeGroupEntry[]
  readonly generatedAt: number
}

export interface HumanMessageEntry {
  readonly id: string
  readonly timestamp: number
  readonly timeText: string
  readonly sender: string
  readonly source: string
  readonly sourceKind: 'feishu' | 'dsh'
  readonly text: string
  readonly truncated: boolean
  readonly feishuMessageId?: string
  readonly sessionId?: string
  readonly groupId?: string
  readonly groupName?: string
  readonly mentionsBot?: boolean
}

export interface SessionDigestTurn {
  readonly turnIndex: number
  readonly timestamp?: number
  readonly userText: string
  readonly sender?: string
  readonly isInternalPerception: boolean
  readonly toolsUsed: readonly string[]
  readonly assistantText: string
}

export interface SessionDigestResult {
  readonly sessionId: string
  readonly title?: string
  readonly groupId?: string
  readonly groupName?: string
  readonly status: ProjectSessionStatus
  readonly totalTurns: number
  readonly turns: readonly SessionDigestTurn[]
  readonly pendingQuestions: readonly PendingQuestionSummary[]
}

export interface FeishuChatRawMessage {
  readonly messageId: string
  readonly timestamp: number
  readonly sender: string
  readonly text: string
  readonly mentionsBot?: boolean
}

export type FeishuChatFetcher = (input: {
  readonly chatId: string
  readonly botmuxSessionId?: string
  readonly limit: number
}) => Promise<readonly FeishuChatRawMessage[]>

export interface ActiveProjectSummary {
  readonly projectKey: string
  readonly project: ProjectIdentity
  readonly projectLabel: string
  readonly groupCount: number
  readonly boundChatId?: string
  readonly boundChatLabel?: string
}

export interface ScopeSelectorInput {
  readonly sessionId?: string
  readonly groupId?: string
  readonly chatId?: string
  readonly projectKey?: string
  readonly project?: {
    readonly model: string
    readonly version?: string
    readonly hardware: string
  }
}

interface CachedFacts {
  readonly versionKey: string
  readonly messages: readonly Omit<HumanMessageEntry, 'source' | 'groupId' | 'groupName'>[]
  readonly excerpt?: AssistantExcerpt
}

interface SessionFactsOut {
  readonly sessionId: string
  readonly messages: readonly HumanMessageEntry[]
  readonly excerpt?: AssistantExcerpt
}

interface DeliveredContextWatermark {
  scopeKey: string
  baselineSeq?: number | undefined
  pendingBaselineMsgId?: string | undefined
  readonly seenMsgKeys: Set<string>
  groupLines: Map<string, string>
  activeProjectsDigest?: string | undefined
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function pickNonEmptyString(candidates: readonly unknown[], fallback: string): string {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim() !== '') return c.trim()
  }
  return fallback
}

function fmtClock(ms: number, short = false): string {
  if (!Number.isFinite(ms) || ms <= 0) return short ? '--:--' : ''
  const d = new Date(ms)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  return short ? hm : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
}

function trunc(text: string, max: number, hint?: string): { readonly text: string; readonly truncated: boolean } {
  const s = text.trim()
  if (s.length <= max) return { text: s, truncated: false }
  const suffix = hint ? `…（已截断，完整原文见${hint}）` : '…'
  return { text: `${s.slice(0, max).trimEnd()}${suffix}`, truncated: true }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((p): p is Record<string, unknown> => isRec(p) && p.type === 'text' && typeof p.text === 'string')
    .map(p => String(p.text))
    .join('\n')
}

function parseTimeMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 1e11) return n
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function msgDedupeKey(m: HumanMessageEntry): string {
  return m.feishuMessageId ? `om:${m.feishuMessageId}` : m.id
}

function pickMostRecentChat(chats: readonly (ChatGroupLink | undefined)[]): ChatGroupLink | undefined {
  let best: ChatGroupLink | undefined
  for (const chat of chats) {
    if (chat !== undefined && (best === undefined || chat.updatedAt > best.updatedAt)) {
      best = chat
    }
  }
  return best
}

/** 清洗 DSH 用户原话：排除 `[系统感知...]`，剥离 `[飞书元信息: ...]` 并提取 `om_xxx` 与发信人。 */
export function parseDshUserMessageText(rawText: string): {
  readonly isInternal: boolean
  readonly cleanText: string
  readonly feishuMessageId?: string
  readonly feishuSenderName?: string
} {
  const trimmed = rawText.trim()
  if (!trimmed || INTERNAL_RE.test(trimmed)) return { isInternal: true, cleanText: '' }
  const match = LARK_META_RE.exec(trimmed)
  if (!match) return { isInternal: false, cleanText: trimmed }
  const meta = match[1] ?? ''
  const om = LARK_MSG_RE.exec(meta)?.[1]
  const rawSender = (LARK_SENDER_RE.exec(meta)?.[1] ?? '').trim()
  const idx = rawSender.indexOf('(')
  const sender = (idx > 0 ? rawSender.slice(0, idx) : rawSender).trim() || undefined
  return {
    isInternal: false,
    cleanText: trimmed.slice(0, match.index).trim(),
    ...(om ? { feishuMessageId: om } : {}),
    ...(sender ? { feishuSenderName: sender } : {}),
  }
}

/** 仅在明确属于模型上线项目时附加 `template=modellaunch`。 */
export function buildSessionWebUrl(
  baseUrl: string,
  sessionId: string,
  groupId?: string,
  opts?: { readonly template?: 'modellaunch' },
): string {
  const base = baseUrl.trim() || 'http://10.37.242.122:3096'
  try {
    const u = new URL(base)
    if (opts?.template === 'modellaunch') u.searchParams.set('template', 'modellaunch')
    if (groupId) u.searchParams.set('group', groupId)
    if (sessionId) u.searchParams.set('session', sessionId)
    return u.toString()
  } catch {
    const params = [
      opts?.template === 'modellaunch' ? 'template=modellaunch' : '',
      groupId ? `group=${encodeURIComponent(groupId)}` : '',
      sessionId ? `session=${encodeURIComponent(sessionId)}` : '',
    ].filter(Boolean)
    return params.length ? `${base}/?${params.join('&')}` : base
  }
}

/** 精准判断飞书消息是否显式 `@机器人`（严禁用 `/@.../u` 误判邮箱）。 */
export function detectFeishuMentionsBot(
  item: Record<string, unknown>,
  opts?: { readonly botOpenId?: string; readonly botName?: string },
): boolean {
  if (item.mentionsBot === true || item.mentionedBot === true) return true
  if (!Array.isArray(item.mentions) || item.mentions.length === 0) return false
  const botId = opts?.botOpenId?.trim() || process.env.DSH_FEISHU_BOT_OPEN_ID?.trim() || ''
  const botName = (opts?.botName?.trim() || process.env.DSH_FEISHU_BOT_NAME?.trim() || '').toLowerCase()
  return item.mentions.some((raw) => {
    if (!isRec(raw)) return false
    if (raw.is_bot === true || raw.isBot === true || raw.type === 'app' || raw.id_type === 'app_id') {
      return true
    }
    const idObj = isRec(raw.id) ? raw.id : undefined
    const ids = [raw.id, raw.open_id, raw.openId, idObj?.open_id, idObj?.app_id]
      .filter((v): v is string => typeof v === 'string')
      .map(s => s.trim())
    const idHit = botId !== '' && ids.includes(botId)
    const nameHit = botName !== '' && typeof raw.name === 'string' && raw.name.trim().toLowerCase() === botName
    return idHit || nameHit
  })
}

/**
 * 双池原话合并：
 * - 先按 `om_xxx` 精确去重；
 * - 再对无 `om_xxx` 命中的飞书/DSH 同文消息按 90 秒时间窗口去重（消除新群首条消息双份现象）；
 * - 飞书 20 + DSH 20 弹性互补（总计 ≤ `limit`），按时间正序输出。
 */
export function mergeAndDedupeHumanMessages(
  dsh: readonly HumanMessageEntry[],
  feishu: readonly HumanMessageEntry[],
  limit = DEFAULT_HUMAN_MESSAGE_LIMIT,
  beforeMs?: number,
): readonly HumanMessageEntry[] {
  const byOm = new Map<string, HumanMessageEntry>()
  const feishuNoOm: HumanMessageEntry[] = []
  const dshUnique: HumanMessageEntry[] = []
  const matchedFeishuSlots = new Set<string>()

  for (const m of feishu) {
    if (beforeMs !== undefined && m.timestamp >= beforeMs) continue
    if (m.feishuMessageId) byOm.set(m.feishuMessageId, m)
    else feishuNoOm.push(m)
  }

  const mergeMeta = (base: HumanMessageEntry, dshMsg: HumanMessageEntry): HumanMessageEntry => ({
    ...base,
    mentionsBot: true,
    ...(dshMsg.sessionId ? { sessionId: dshMsg.sessionId } : {}),
    ...(dshMsg.groupId ? { groupId: dshMsg.groupId } : {}),
    ...(dshMsg.groupName ? { groupName: dshMsg.groupName } : {}),
  })

  for (const m of dsh) {
    if (beforeMs !== undefined && m.timestamp >= beforeMs) continue
    if (m.feishuMessageId) {
      const prev = byOm.get(m.feishuMessageId)
      if (prev) {
        byOm.set(m.feishuMessageId, mergeMeta(prev, m))
        matchedFeishuSlots.add(`om:${m.feishuMessageId}`)
        continue
      }
    }

    // 兜底：无 om_xxx 或未命中 om_xxx 时，若与任一飞书消息正文一致且时间差 ≤ 90s，合并去重
    const normBody = m.text.trim()
    let matchedContent = false
    if (normBody !== '') {
      for (const [omId, fMsg] of byOm.entries()) {
        const slot = `om:${omId}`
        if (matchedFeishuSlots.has(slot) || fMsg.sourceKind !== 'feishu') continue
        if (fMsg.text.trim() === normBody && Math.abs(fMsg.timestamp - m.timestamp) <= CONTENT_DEDUPE_WINDOW_MS) {
          byOm.set(omId, mergeMeta(fMsg, m))
          matchedFeishuSlots.add(slot)
          matchedContent = true
          break
        }
      }
      if (!matchedContent) {
        for (let i = 0; i < feishuNoOm.length; i++) {
          const slot = `noom:${String(i)}`
          const fMsg = feishuNoOm[i]
          if (fMsg === undefined || matchedFeishuSlots.has(slot)) continue
          if (fMsg.text.trim() === normBody && Math.abs(fMsg.timestamp - m.timestamp) <= CONTENT_DEDUPE_WINDOW_MS) {
            feishuNoOm[i] = mergeMeta(fMsg, m)
            matchedFeishuSlots.add(slot)
            matchedContent = true
            break
          }
        }
      }
    }
    if (matchedContent) continue

    if (m.feishuMessageId) byOm.set(m.feishuMessageId, m)
    else dshUnique.push(m)
  }

  const all = [...byOm.values(), ...feishuNoOm, ...dshUnique]
  const cap = Math.max(1, Math.min(limit, MAX_HUMAN_MESSAGE_LIMIT))
  const desc = (a: HumanMessageEntry, b: HumanMessageEntry) => b.timestamp - a.timestamp || a.id.localeCompare(b.id)
  const fp = all.filter(m => m.sourceKind === 'feishu').sort(desc)
  const dp = all.filter(m => m.sourceKind === 'dsh').sort(desc)
  const half = Math.floor(cap / 2)
  let fq = Math.min(fp.length, half)
  let dq = Math.min(dp.length, cap - half)
  let rem = cap - fq - dq
  if (rem > 0 && fp.length > fq) {
    const add = Math.min(rem, fp.length - fq)
    fq += add
    rem -= add
  }
  if (rem > 0 && dp.length > dq) {
    dq += Math.min(rem, dp.length - dq)
  }
  return [...fp.slice(0, fq), ...dp.slice(0, dq)]
    .sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id))
}

async function readGroupRunInfo(
  group: AgentGroupRecord,
  workspaces: readonly Workspace[],
): Promise<GroupRunInfo | undefined> {
  if (!group.dirName) return undefined
  const sessSet = new Set<string>(group.sessionIds)
  const ordered = [
    ...workspaces.filter(w => w.sessionIds.some(id => sessSet.has(id))),
    ...workspaces.filter(w => !w.sessionIds.some(id => sessSet.has(id))),
  ]
  let groupDir: string | undefined
  let wsRoot: string | undefined
  for (const ws of ordered) {
    const d = join(ws.path, '.tmp', group.dirName)
    if (await access(d).then(() => true, () => false)) {
      groupDir = d
      wsRoot = ws.path
      break
    }
  }
  if (!groupDir || !wsRoot) return undefined

  const runs: { runPath: string; dir: string; mtimeMs: number }[] = []
  const probe = async (dir: string) => {
    const runPath = join(dir, 'run.json')
    const st = await stat(runPath).catch(() => undefined)
    if (st) runs.push({ runPath, dir, mtimeMs: st.mtimeMs })
  }
  await probe(groupDir)
  for (const entry of await readdir(groupDir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await probe(join(groupDir, entry.name))
  }
  const latest = runs.sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
  const workDir = latest?.dir ?? groupDir

  let serviceId: string | undefined
  let feishuReportUrl: string | undefined
  let latestStage: string | undefined
  if (latest) {
    try {
      const parsed: unknown = JSON.parse(await readFile(latest.runPath, 'utf8'))
      if (isRec(parsed)) {
        const target = isRec(parsed.target) ? parsed.target : undefined
        if (typeof target?.service_id === 'string' && target.service_id.trim()) {
          serviceId = target.service_id.trim()
        }
        const url = parsed.feishu_report_url ?? parsed.report_url ?? target?.feishu_report_url
        if (typeof url === 'string' && url.trim()) feishuReportUrl = url.trim()
      }
    } catch {}
  }

  const ledger = await readFile(join(workDir, 'ledger.jsonl'), 'utf8').catch(() => '')
  for (const line of ledger.split(/\r?\n/u).filter(Boolean).slice(-40)) {
    try {
      const ev: unknown = JSON.parse(line)
      if (isRec(ev) && typeof ev.stage === 'string' && ev.stage.trim()) {
        const typeStr = typeof ev.type === 'string' ? ev.type.trim() : ''
        latestStage = typeStr ? `${ev.stage.trim()}:${typeStr}` : ev.stage.trim()
      }
      if (!feishuReportUrl) feishuReportUrl = FEISHU_URL_RE.exec(line)?.[0]
    } catch {}
  }

  return {
    tempRelDir: relative(wsRoot, workDir) || `.tmp/${group.dirName}`,
    ...(serviceId ? { serviceId } : {}),
    ...(feishuReportUrl ? { feishuReportUrl } : {}),
    ...(latestStage ? { latestStage } : {}),
  }
}

/** 默认飞书群历史拉取器：优先 `botmux history`，降级 `lark-cli`。 */
export async function fetchFeishuChatMessagesDefault(input: {
  readonly chatId: string
  readonly botmuxSessionId?: string
  readonly limit: number
}): Promise<readonly FeishuChatRawMessage[]> {
  const limit = Math.max(1, Math.min(input.limit, 100))
  const rawSid = stripBotmuxSessionPrefix(input.botmuxSessionId)
  const parseJsonTail = (out: string): unknown => {
    const idx = out.indexOf('{')
    return idx >= 0 ? JSON.parse(out.slice(idx)) : undefined
  }

  if (rawSid) {
    try {
      const { stdout } = await execFileAsync(
        'botmux',
        ['history', '--session-id', rawSid, '--scope', 'chat', '--limit', String(limit)],
        { timeout: 3_500, maxBuffer: 2 * 1024 * 1024 },
      )
      const parsed = parseJsonTail(stdout)
      if (isRec(parsed) && Array.isArray(parsed.messages)) {
        return parsed.messages.flatMap((m): FeishuChatRawMessage[] => {
          if (!isRec(m) || m.senderType !== 'user' || m.msgType === 'system') return []
          if (typeof m.content !== 'string' || !m.content.trim()) return []
          return [{
            messageId: typeof m.messageId === 'string' ? m.messageId.trim() : '',
            timestamp: parseTimeMs(m.createTime),
            sender: pickNonEmptyString([m.senderName, m.senderId], '群成员'),
            text: m.content.trim(),
            mentionsBot: detectFeishuMentionsBot(m),
          }]
        })
      }
    } catch {}
  }

  try {
    const { stdout } = await execFileAsync(
      'lark-cli',
      ['im', '+chat-messages-list', '--as', 'user', '--chat-id', input.chatId, '--page-size', String(Math.min(limit, 50))],
      { timeout: 4_000, maxBuffer: 2 * 1024 * 1024 },
    )
    const parsed = parseJsonTail(stdout)
    const list = isRec(parsed) && isRec(parsed.data) && Array.isArray(parsed.data.messages)
      ? parsed.data.messages
      : []
    return list.flatMap((m): FeishuChatRawMessage[] => {
      if (!isRec(m) || m.deleted === true || m.msg_type === 'system') return []
      const s = isRec(m.sender) ? m.sender : undefined
      if (s?.sender_type !== 'user' || s.is_agent === true) return []
      if (typeof m.content !== 'string' || !m.content.trim()) return []
      return [{
        messageId: typeof m.message_id === 'string' ? m.message_id.trim() : '',
        timestamp: parseTimeMs(m.create_time),
        sender: pickNonEmptyString([s.name, s.id], '群成员'),
        text: m.content.trim(),
        mentionsBot: detectFeishuMentionsBot(m),
      }]
    })
  } catch {
    return []
  }
}

function extractPendingFromSummary(summary: SessionSummary | undefined): readonly PendingQuestionSummary[] {
  const vals = summary?.projections?.values as Record<string, unknown> | undefined
  const uq = vals !== undefined && isRec(vals.userQuestions) ? vals.userQuestions : undefined
  const active = Array.isArray(uq?.active) ? uq.active : []
  return active.flatMap((item): PendingQuestionSummary[] => {
    if (!isRec(item) || typeof item.callId !== 'string' || !Array.isArray(item.questions)) return []
    const qs = item.questions
      .filter((q): q is Record<string, unknown> => isRec(q) && typeof q.id === 'string' && typeof q.question === 'string')
      .map((q) => {
        const options = Array.isArray(q.options)
          ? q.options
            .filter((o): o is Record<string, unknown> => isRec(o) && typeof o.label === 'string')
            .map(o => String(o.label))
          : undefined
        return {
          id: String(q.id),
          question: String(q.question),
          ...(options !== undefined ? { options } : {}),
        }
      })
    return qs.length ? [{ callId: item.callId, state: item.state === 'continued' ? 'continued' : 'open', questions: qs }] : []
  })
}

function extractTitle(summary: SessionSummary | undefined): string | undefined {
  const vals = summary?.projections?.values as Record<string, unknown> | undefined
  const title = vals?.title
  if (typeof title === 'string' && title.trim()) return title.trim()
  return isRec(title) && typeof title.title === 'string' && title.title.trim() ? title.title.trim() : undefined
}

/** 渲染单条分组摘要块（供增量 diff 比较，严格排除当前会话自身的状态与回复摘录以防自回声）。 */
function renderGroupBlockForDelta(
  g: ScopeGroupEntry,
  currentSessionId: string,
  currentGroupId: string | undefined,
  excerpts?: ReadonlyMap<string, AssistantExcerpt>,
): string | undefined {
  const isCurrentGroup = currentGroupId === g.groupId
  const peers = g.sessions.filter(s => s.sessionId !== currentSessionId)
  // 当前分组若仅含本会话自身且无 `.tmp` 产物，不生成自回声行
  if (isCurrentGroup && peers.length === 0 && !g.runInfo) return undefined

  const effectiveSessions = isCurrentGroup ? peers : g.sessions
  const status: ProjectSessionStatus = effectiveSessions.some(s => s.status === 'waiting_question')
    ? 'waiting_question'
    : (effectiveSessions.some(s => s.status === 'running') ? 'running' : 'idle')
  const stText = status === 'waiting_question' ? '待确认' : (status === 'running' ? '运行中' : '空闲')
  const who = g.creatorName ?? g.creator
  const curMark = isCurrentGroup ? '（当前）' : ''
  const lines: string[] = [
    `- **${g.name}**${curMark}（状态：${stText}${who ? ` · 发起人：${who}` : ''}，groupId=${g.groupId}）`,
  ]
  if (g.runInfo) {
    const parts = [
      `目录：\`${g.runInfo.tempRelDir}\``,
      g.runInfo.serviceId ? `service_id：\`${g.runInfo.serviceId}\`` : '',
      g.runInfo.latestStage ? `最新阶段：\`${g.runInfo.latestStage}\`` : '',
      g.runInfo.feishuReportUrl ? `报告：[查看文档](${g.runInfo.feishuReportUrl})` : '',
    ].filter(Boolean)
    lines.push(`  - ${parts.join(' | ')}`)
  } else if (g.dirName) {
    lines.push(`  - 目录：\`.tmp/${g.dirName}\``)
  }

  const latestPeer = effectiveSessions[0]
  if (latestPeer) {
    const sTitle = latestPeer.title ?? '未命名会话'
    const link = latestPeer.webUrl ? `[${sTitle}](${latestPeer.webUrl})` : sTitle
    lines.push(`  - 最新会话：${link}（sessionId=${latestPeer.sessionId}）`)
  }

  for (const s of peers.slice(0, isCurrentGroup ? 3 : 1)) {
    const ex = s.latestAssistantExcerpt ?? excerpts?.get(s.sessionId)
    if (ex?.text) {
      lines.push(`  - 同行 AI 最近结论（${s.title ?? s.sessionId}，${ex.timeText}）：${ex.text}`)
    }
  }
  for (const s of effectiveSessions) {
    for (const pq of s.pendingQuestions) {
      const qs = pq.questions
        .map(q => `${q.id}: ${q.question}${q.options?.length ? ` [选项: ${q.options.join(' / ')}]` : ''}`)
        .join('；')
      lines.push(`  - 待确认提问（sessionId=${s.sessionId}, callId=${pq.callId}, state=${pq.state}）：${qs}`)
    }
  }
  return lines.join('\n')
}

function formatActiveProjectLines(projects: readonly ActiveProjectSummary[]): readonly string[] {
  return projects.slice(0, 15).map((p) => {
    const bind = p.boundChatId ? `已绑群(${p.boundChatLabel ?? p.boundChatId})` : '未绑群'
    const label = `${p.project.model} / ${p.project.version} / ${p.project.hardware}`
    return `- ${label} | \`${p.projectKey}\` | ${p.groupCount} 组 | ${bind}`
  })
}

function formatHumanMsgLine(m: HumanMessageEntry): string {
  const timePart = m.timeText ? `${m.timeText} ` : ''
  return `- [${timePart}${m.source}] ${m.sender}：${m.text.replace(/\r?\n/gu, ' / ')}`
}

/** 渲染 `runtime-context` 准静态坐标（~250–350B，未换绑时内容永不变动，保住 KV-Cache）。 */
export function renderStaticCoordinateContext(input: {
  readonly sessionId: string
  readonly group?: { readonly id: string; readonly name: string }
  readonly project?: ProjectIdentity
  readonly projectKey?: string
  readonly chat?: ChatGroupLink
}): string {
  const groupPart = input.group
    ? `分组：${input.group.name}（groupId=${input.group.id}）`
    : '分组：未归属自定义分组'
  const lines: string[] = [
    `- 当前坐标：sessionId=${input.sessionId} | ${groupPart}`,
    input.project && input.projectKey
      ? `- 模型上线项目：${formatProjectLabel(input.project)}（projectKey=${input.projectKey}）`
      : '- 模型上线项目：当前分组未关联模型上线项目',
  ]
  if (input.chat) {
    const c = input.chat
    const kind = c.chatType === 'p2p' ? '关联飞书私聊' : '关联飞书群'
    const label = c.chatLabel ? `${c.chatLabel}（chatId=${c.chatId}）` : `chatId=${c.chatId}`
    const bot = c.larkAppId ? ` | bot=${c.larkAppId}` : ''
    const bmx = c.botmuxSessionId ? ` | botmux_sid=${c.botmuxSessionId}` : ''
    lines.push(`- ${kind}：${label}${bot}${bmx}`)
  }
  lines.push('- 同项目分组动态与跨会话人类原话由宿主按轮增量注入；查阅更早历史或派活可使用 project-assistant Skill。')
  return lines.join('\n')
}

/** 渲染全量纯客观实时上下文 Markdown（供 `GET /map?format=markdown` 与调试使用）。 */
export function renderScopeContextMarkdown(
  snapshot: ScopeSnapshot,
  humanMessages: readonly HumanMessageEntry[],
  opts?: {
    readonly excerpts?: ReadonlyMap<string, AssistantExcerpt>
    readonly activeProjects?: readonly ActiveProjectSummary[]
  },
): string {
  const lines: string[] = [
    snapshot.project
      ? `# 实时项目上下文：${formatProjectLabel(snapshot.project)}`
      : '# 当前会话实时客观上下文',
  ]
  const coords = [
    snapshot.currentSessionId ? `sessionId=${snapshot.currentSessionId}` : '',
    snapshot.currentGroupId
      ? `分组：${snapshot.currentGroupName ?? snapshot.currentGroupId}（groupId=${snapshot.currentGroupId}）`
      : '分组：未归属自定义分组',
  ].filter(Boolean)
  lines.push(`- 当前坐标：${coords.join(' | ')}`)
  lines.push(
    snapshot.project && snapshot.projectKey
      ? `- 模型上线项目：${formatProjectLabel(snapshot.project)}（projectKey=${snapshot.projectKey}）`
      : '- 模型上线项目：当前分组未关联模型上线项目',
  )
  if (snapshot.chat) {
    const c = snapshot.chat
    const kind = c.chatType === 'p2p' ? '飞书私聊' : '飞书群'
    const label = c.chatLabel ? `${c.chatLabel}（chatId=${c.chatId}）` : `chatId=${c.chatId}`
    const bot = c.larkAppId ? ` | bot=${c.larkAppId}` : ''
    const bmx = c.botmuxSessionId ? ` | botmux_sid=${c.botmuxSessionId}` : ''
    lines.push(`- ${kind}：${label}${bot}${bmx}`)
  }

  if (snapshot.groups.length > 0) {
    lines.push('', snapshot.project ? '## 一、同项目活跃分组' : '## 一、当前分组会话')
    for (const g of snapshot.groups) {
      const st = g.status === 'waiting_question' ? '待确认' : (g.status === 'running' ? '运行中' : '空闲')
      const who = g.creatorName ?? g.creator
      const curMark = snapshot.currentGroupId === g.groupId ? '（当前）' : ''
      lines.push(`- **${g.name}**${curMark}（状态：${st}${who ? ` · 发起人：${who}` : ''}，groupId=${g.groupId}）`)
      if (g.runInfo) {
        const parts = [
          `目录：\`${g.runInfo.tempRelDir}\``,
          g.runInfo.serviceId ? `service_id：\`${g.runInfo.serviceId}\`` : '',
          g.runInfo.latestStage ? `最新阶段：\`${g.runInfo.latestStage}\`` : '',
          g.runInfo.feishuReportUrl ? `报告：[查看文档](${g.runInfo.feishuReportUrl})` : '',
        ].filter(Boolean)
        lines.push(`  - ${parts.join(' | ')}`)
      } else if (g.dirName) {
        lines.push(`  - 目录：\`.tmp/${g.dirName}\``)
      }
      if (g.latestSessionId) {
        const ls = g.sessions.find(s => s.sessionId === g.latestSessionId)
        const sTitle = g.latestSessionTitle ?? '未命名会话'
        const link = ls?.webUrl ? `[${sTitle}](${ls.webUrl})` : sTitle
        lines.push(`  - 最新会话：${link}${ls?.isCurrent ? '（当前会话）' : ''}（sessionId=${g.latestSessionId}）`)
      }
      const peers = snapshot.currentGroupId === g.groupId
        ? g.sessions.filter(s => s.sessionId !== snapshot.currentSessionId).slice(0, 3)
        : g.sessions.slice(0, 1)
      for (const s of peers) {
        const ex = s.latestAssistantExcerpt ?? opts?.excerpts?.get(s.sessionId)
        if (ex?.text) lines.push(`  - 同行 AI 最近结论（${s.title ?? s.sessionId}，${ex.timeText}）：${ex.text}`)
      }
      for (const s of g.sessions) {
        for (const pq of s.pendingQuestions) {
          const qs = pq.questions
            .map(q => `${q.id}: ${q.question}${q.options?.length ? ` [选项: ${q.options.join(' / ')}]` : ''}`)
            .join('；')
          lines.push(`  - 待确认提问（sessionId=${s.sessionId}, callId=${pq.callId}, state=${pq.state}）：${qs}`)
        }
      }
    }
  }

  const fc = humanMessages.filter(m => m.sourceKind === 'feishu').length
  const dc = humanMessages.filter(m => m.sourceKind === 'dsh').length
  lines.push('', `## 二、最近 ${humanMessages.length} 条人类原话流（飞书群 ${fc} 条 + DSH 会话 ${dc} 条，按时间正序）`)
  if (!humanMessages.length) {
    lines.push('- 近期暂无人类原话记录。')
  } else {
    for (const m of humanMessages) lines.push(formatHumanMsgLine(m))
  }

  if (!snapshot.project && opts?.activeProjects) {
    lines.push('', '## 三、当前 DSH 活跃模型上线项目清单（最多 15 项）')
    if (!opts.activeProjects.length) {
      lines.push('- 暂无活跃模型上线项目。')
    } else {
      lines.push(...formatActiveProjectLines(opts.activeProjects))
    }
  }
  return lines.join('\n')
}

export class ProjectContextService {
  private readonly baseUrl: string
  private readonly chatFetcher: FeishuChatFetcher
  private readonly now: () => number
  private readonly sessionCache = new Map<string, CachedFacts>()
  private readonly chatCache = new Map<
    string,
    { readonly fetchedAt: number; readonly messages: readonly FeishuChatRawMessage[] }
  >()

  private readonly chatInFlight = new Map<string, Promise<readonly FeishuChatRawMessage[]>>()
  private readonly lastInjectedText = new Map<string, string>()
  private readonly deliveredWatermarks = new Map<string, DeliveredContextWatermark>()
  private readonly lastAskCallId = new Map<string, string>()
  private readonly blockingQuestions = new Map<string, Map<string, LiveBlockingQuestion>>()
  private readonly openedListeners = new Set<(entry: LiveBlockingQuestion) => void>()

  constructor(
    private readonly ctx: Context,
    private readonly modelLaunchStore: ModelLaunchViewStore,
    private readonly bindingsStore: ProjectBindingsStore,
    private readonly avatarCache: ActorAvatarCache,
    options?: { readonly baseUrl?: string; readonly chatFetcher?: FeishuChatFetcher; readonly now?: () => number },
  ) {
    const rawBase = options?.baseUrl ?? process.env.DSH_WEB_URL?.trim() ?? 'http://10.37.242.122:3096'
    this.baseUrl = rawBase.replace(/\/+$/u, '')
    this.chatFetcher = options?.chatFetcher ?? fetchFeishuChatMessagesDefault
    this.now = options?.now ?? (() => Date.now())
  }

  /**
   * 注册动静分离注入管道：
   * - `runtime-context`（`personal:project-context`）仅输出 ~250–350B 准静态坐标；
   * - `agent/pre-step` 按轮纯增量（append-only）追加动态分组与外部人类原话。
   */
  registerPromptInjection(): void {
    this.ctx.systemPrompt.context({
      name: PROJECT_CONTEXT_NAME,
      order: this.ctx.systemPrompt.getContextOrder('AGENT_GROUPS_TEMP') + 2,
      interpolate: false,
      text: (c) => {
        const sid = c.agent?.session.id
        return sid !== undefined ? (this.lastInjectedText.get(sid) ?? '') : ''
      },
    })

    this.ctx.on('session/disposed', (s) => {
      this.lastInjectedText.delete(s.id)
      this.deliveredWatermarks.delete(s.id)
      this.lastAskCallId.delete(s.id)
      this.blockingQuestions.delete(s.id)
    })

    // 追踪已落盘基线消息的真实 event.seq，供压缩自愈校验 surface.nodes 存活状态。
    this.ctx.on('session/event', (session, ev) => {
      if (ev.type !== 'user/message' || ev.data.source.kind !== 'project-context') return
      const wm = this.deliveredWatermarks.get(session.id)
      if (wm !== undefined && wm.pendingBaselineMsgId !== undefined && String(ev.data.id) === wm.pendingBaselineMsgId) {
        wm.baselineSeq = Number(ev.seq)
        wm.pendingBaselineMsgId = undefined
      }
    }, { global: true })

    this.ctx.on('system-prompt/assemble', async (_a, context, next) => {
      const s = context.agent?.session
      let text = ''
      if (s && s.header.origin !== 'subagent' && await this.isAssistantGroupSession(s.id)) {
        text = await Promise.race([
          this.buildStaticCoordinateContext(s.id).catch(() => ''),
          new Promise<string>((resolve) => {
            setTimeout(() => { resolve('') }, INJECT_TIMEOUT_MS)
          }),
        ])
      }
      if (s) {
        this.lastInjectedText.delete(s.id)
        if (text) {
          if (this.lastInjectedText.size >= MAX_CACHE) {
            const oldest = this.lastInjectedText.keys().next().value
            if (oldest !== undefined) this.lastInjectedText.delete(oldest)
          }
          this.lastInjectedText.set(s.id, text)
        }
      }
      const assembly = await next()
      const entry = assembly.contexts.find(c => c.name === PROJECT_CONTEXT_NAME)
      if (entry) {
        entry.text = text
        entry.interpolate = false
      }
      return assembly
    }, { prepend: true })

    this.ctx.on('agent/pre-step', async ({ agent, step, signal }, next): Promise<PreStepDecision> => {
      const decision = await next()
      if (decision.kind === 'reject' || signal.aborted) return decision
      const session = agent.session
      if (session.header.origin === 'subagent' || !(await this.isAssistantGroupSession(session.id))) {
        return decision
      }
      const contextMsg = await Promise.race([
        this.buildPreStepDeltaMessage(session, step, signal).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          setTimeout(() => { resolve(undefined) }, INJECT_TIMEOUT_MS)
        }),
      ])
      if (contextMsg === undefined) return decision
      return {
        ...decision,
        messages: [...decision.messages, contextMsg],
      }
    }, { prepend: true })
  }

  /** 仅项目助理相关分组（登记在 `chats` 表中的飞书群/私聊分组）才自动注入项目上下文，其他业务/普通会话保持 DSH 原样。 */
  private async isAssistantGroupSession(sessionId: string): Promise<boolean> {
    const group = this.ctx.agentGroups.groupOf(brandString<SessionId>(sessionId))
    if (!group) return false
    return this.bindingsStore.isChatGroup(group.id)
  }

  /** 构建 `runtime-context` 准静态坐标（~250–350B，不含动态消息与时间）。 */
  async buildStaticCoordinateContext(sessionId: string): Promise<string> {
    const sid = brandString<SessionId>(sessionId)
    const group = this.ctx.agentGroups.groupOf(sid)
    if (!group || !(await this.bindingsStore.isChatGroup(group.id))) return ''

    const [metaMap, chats] = await Promise.all([
      this.modelLaunchStore.listGroupMetadata(),
      this.bindingsStore.listChats(),
    ])
    const meta = metaMap[group.id]
    const project: ProjectIdentity | undefined = meta
      ? { model: meta.model, version: meta.version, hardware: meta.hardware }
      : undefined
    const projectKey = project ? buildProjectKey(project) : undefined
    const chatByGid = new Map(chats.map(c => [c.groupId, c]))
    let chat = chatByGid.get(group.id)
    if (!chat && projectKey) {
      const siblingChats = this.ctx.agentGroups.list()
        .filter((g) => {
          const m = metaMap[g.id]
          return m !== undefined && buildProjectKey(m) === projectKey
        })
        .map(g => chatByGid.get(g.id))
      chat = pickMostRecentChat(siblingChats)
    }

    return renderStaticCoordinateContext({
      sessionId,
      group: { id: group.id, name: group.name },
      ...(project ? { project } : {}),
      ...(projectKey ? { projectKey } : {}),
      ...(chat ? { chat } : {}),
    })
  }

  /** 轻量计算当前会话的 `scopeKey`（零事件/磁盘/飞书 IO），用于 `step > 1` 快速门控。 */
  private async resolveCurrentScopeKey(sessionId: string): Promise<string> {
    const sid = brandString<SessionId>(sessionId)
    const group = this.ctx.agentGroups.groupOf(sid)
    if (!group) return `session:${sessionId}`
    const meta = (await this.modelLaunchStore.listGroupMetadata())[group.id]
    if (meta) return buildProjectKey(meta)
    const chat = await this.bindingsStore.getChatByGroupId(group.id)
    return chat ? `chat:${chat.chatId}` : `group:${group.id}`
  }

  /** 为 `agent/pre-step` 计算基线或纯增量 `<system-reminder>` 消息（无变化时返回 undefined，0 字节追加）。 */
  private async buildPreStepDeltaMessage(session: Session, step: number, signal?: AbortSignal) {
    const sessionId = String(session.id)
    let watermark = this.deliveredWatermarks.get(sessionId)

    // 压缩自愈：若基线 seq 已被 compaction 移出 surface.nodes，立即重置水位重发基线
    if (watermark?.baselineSeq !== undefined) {
      const stillVisible = session.surface.nodes.some(n => Number(n) === watermark?.baselineSeq)
      if (!stillVisible) {
        this.deliveredWatermarks.delete(sessionId)
        watermark = undefined
      }
    }

    // 步数门控：step > 1 仅在 scopeKey 变化（如 step 1 刚完成换绑）或基线缺失时放行，其余直接 0 IO 跳过
    const currentScopeKey = await this.resolveCurrentScopeKey(sessionId)
    if (step > 1 && watermark !== undefined && watermark.scopeKey === currentScopeKey) {
      return undefined
    }

    const snapshot = (await this.buildScopeSnapshot({ sessionId }, signal)) ?? {
      scopeKey: currentScopeKey,
      currentSessionId: sessionId,
      groups: [],
      generatedAt: this.now(),
    }
    const [{ messages: allMessages, excerpts }, activeProjects] = await Promise.all([
      this.collectMessagesAndExcerpts(snapshot, { limit: DEFAULT_HUMAN_MESSAGE_LIMIT }),
      snapshot.project ? Promise.resolve(undefined) : this.listActiveProjects(),
    ])

    // 彻底排除本会话自回声
    const externalMessages = allMessages.filter(m => m.sessionId !== sessionId)
    const currentGroupLines = new Map<string, string>()
    for (const g of snapshot.groups) {
      const block = renderGroupBlockForDelta(g, sessionId, snapshot.currentGroupId, excerpts)
      if (block !== undefined) currentGroupLines.set(g.groupId, block)
    }
    const activeProjectLines = activeProjects !== undefined ? formatActiveProjectLines(activeProjects) : undefined
    const activeProjectsDigest = activeProjectLines?.join('\n')

    if (watermark === undefined || watermark.scopeKey !== snapshot.scopeKey) {
      const header = snapshot.project
        ? `# 项目实时上下文基线：${formatProjectLabel(snapshot.project)}`
        : '# 会话实时上下文基线（未关联模型上线项目）'
      const body: string[] = ['<system-reminder>', header]
      if (currentGroupLines.size > 0) {
        body.push('', snapshot.project ? '## 同项目活跃分组' : '## 同组同行会话', ...currentGroupLines.values())
      }
      const fc = externalMessages.filter(m => m.sourceKind === 'feishu').length
      const dc = externalMessages.filter(m => m.sourceKind === 'dsh').length
      body.push('', `## 最近 ${externalMessages.length} 条外部人类原话（飞书群 ${fc} 条 + DSH 会话 ${dc} 条，按时间正序）`)
      if (externalMessages.length === 0) {
        body.push('- 近期暂无外部人类原话记录。')
      } else {
        for (const m of externalMessages) body.push(formatHumanMsgLine(m))
      }
      if (activeProjectLines !== undefined) {
        body.push('', '## 当前 DSH 活跃模型上线项目清单（最多 15 项）')
        if (activeProjectLines.length === 0) body.push('- 暂无活跃模型上线项目。')
        else body.push(...activeProjectLines)
      }
      body.push('</system-reminder>')
      const text = body.join('\n')
      const contextMsg = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'project-context', form: 'snapshot', sections: [{ name: PROJECT_CONTEXT_NAME, text }] },
      })

      this.rememberWatermark(sessionId, {
        scopeKey: snapshot.scopeKey,
        pendingBaselineMsgId: String(contextMsg.id),
        seenMsgKeys: new Set(externalMessages.map(msgDedupeKey)),
        groupLines: currentGroupLines,
        ...(activeProjectsDigest !== undefined ? { activeProjectsDigest } : {}),
      })
      return contextMsg
    }

    // 增量模式：仅推送新增外部原话、变动分组行及（未绑时）活跃项目清单变化
    const newMessages = externalMessages.filter(m => !watermark.seenMsgKeys.has(msgDedupeKey(m)))
    const changedGroups: string[] = []
    for (const [gid, line] of currentGroupLines.entries()) {
      if (watermark.groupLines.get(gid) !== line) changedGroups.push(line)
    }
    for (const gid of watermark.groupLines.keys()) {
      if (!currentGroupLines.has(gid)) changedGroups.push(`- 分组（groupId=${gid}）已移除或不再属于当前作用域`)
    }
    const projectsChanged = activeProjectsDigest !== undefined
      && activeProjectsDigest !== watermark.activeProjectsDigest

    if (newMessages.length === 0 && changedGroups.length === 0 && !projectsChanged) {
      return undefined
    }

    const body: string[] = ['<system-reminder>', '# 项目实时上下文增量']
    if (changedGroups.length > 0) {
      body.push('', '## 分组动态变化', ...changedGroups)
    }
    if (newMessages.length > 0) {
      body.push('', `## 新增 ${newMessages.length} 条外部人类原话（按时间正序）`)
      for (const m of newMessages) body.push(formatHumanMsgLine(m))
    }
    if (projectsChanged && activeProjectLines !== undefined) {
      body.push('', '## 活跃模型上线项目清单更新')
      if (activeProjectLines.length === 0) body.push('- 暂无活跃模型上线项目。')
      else body.push(...activeProjectLines)
    }
    body.push('</system-reminder>')

    for (const m of newMessages) {
      watermark.seenMsgKeys.add(msgDedupeKey(m))
      if (watermark.seenMsgKeys.size > MAX_SEEN_MSG_KEYS) {
        const oldest = watermark.seenMsgKeys.values().next().value
        if (oldest !== undefined) watermark.seenMsgKeys.delete(oldest)
      }
    }
    watermark.groupLines = currentGroupLines
    watermark.activeProjectsDigest = activeProjectsDigest

    const text = body.join('\n')
    const summaryParts = [
      changedGroups.length > 0 ? `${changedGroups.length} 组动态` : '',
      newMessages.length > 0 ? `${newMessages.length} 条外部原话` : '',
      projectsChanged ? '项目清单更新' : '',
    ].filter(Boolean)
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'project-context',
        form: 'notice',
        summary: boundContextSummary(`项目上下文增量：${summaryParts.join('，')}`),
      },
    })
  }

  private rememberWatermark(sessionId: string, wm: DeliveredContextWatermark): void {
    this.deliveredWatermarks.delete(sessionId)
    if (this.deliveredWatermarks.size >= MAX_CACHE) {
      const oldest = this.deliveredWatermarks.keys().next().value
      if (oldest !== undefined) this.deliveredWatermarks.delete(oldest)
    }
    this.deliveredWatermarks.set(sessionId, wm)
  }

  onBlockingQuestionOpened(listener: (entry: LiveBlockingQuestion) => void): () => void {
    this.openedListeners.add(listener)
    return () => { this.openedListeners.delete(listener) }
  }

  /** 注册前台阻塞 `ask_user_question` 协作式竞速拦截器（保留 uiSignal 同步消隐与 NO_PROVIDER 挂起）。 */
  registerBlockingQuestionInterceptor(): void {
    this.ctx.on('session/event', (s, ev) => {
      if (ev.type === 'tool/call' && ev.data.name === 'ask_user_question') {
        this.lastAskCallId.set(s.id, ev.data.callId)
      }
    }, { global: true })

    this.ctx.on('user-questions/request', async (request, next) => {
      const isProtected = request.questions.some(
        q => q.intent?.kind === 'approval' || q.intent?.kind === 'plan-review',
      )
      if (!request.agent || isProtected) return next()

      const sessionId = String(request.agent.id)
      const callId = request.wait?.callId
        ? String(request.wait.callId)
        : (this.lastAskCallId.get(sessionId) ?? `ask-${randomUUID().slice(0, 8)}`)

      const state = { settled: false, externalWon: false, uiSettled: false }
      let resolveExt!: (a: AskUserQuestionAnswer) => void
      let rejectExt!: (r: Error) => void
      const externalPromise = new Promise<AskUserQuestionAnswer>((resolve, reject) => {
        resolveExt = (ans) => {
          if (state.settled) return
          state.settled = true
          state.externalWon = true
          resolve(ans)
        }
        rejectExt = (err) => {
          if (state.settled) return
          state.settled = true
          reject(err)
        }
      })

      const entry: LiveBlockingQuestion = {
        sessionId,
        callId,
        openedAt: this.now(),
        questions: request.questions,
        resolve: resolveExt,
        reject: rejectExt,
      }
      const sMap = this.blockingQuestions.get(sessionId) ?? new Map<string, LiveBlockingQuestion>()
      sMap.set(callId, entry)
      this.blockingQuestions.set(sessionId, sMap)
      for (const listener of this.openedListeners) {
        try { listener(entry) } catch {}
      }

      const uiAbort = new AbortController()
      const origSignal = request.signal
      const uiSignal = origSignal ? AbortSignal.any([origSignal, uiAbort.signal]) : uiAbort.signal
      if (Object.isExtensible(request)) (request as { signal?: AbortSignal }).signal = uiSignal

      const onAbort = (): void => {
        const rawReason: unknown = origSignal?.reason
        const err = rawReason instanceof Error
          ? rawReason
          : new Error(typeof rawReason === 'string' ? rawReason : 'ask_user_question aborted')
        rejectExt(err)
      }
      if (origSignal) {
        if (origSignal.aborted) onAbort()
        else origSignal.addEventListener('abort', onAbort, { once: true })
      }

      const uiTracked = Promise.resolve()
        .then(() => next())
        .then(
          (ans) => { state.uiSettled = true; return ans },
          (err: unknown) => { state.uiSettled = true; throw err },
        )
      uiTracked.catch(() => {})

      const uiRace = uiTracked.catch(async (err: unknown) => {
        if (
          isRec(err)
          && String(err.code) === 'NO_PROVIDER'
          && await this.canSuspendForFeishu(sessionId).catch(() => false)
        ) {
          return externalPromise
        }
        throw err
      })

      try {
        return await Promise.race([uiRace, externalPromise])
      } finally {
        state.settled = true
        origSignal?.removeEventListener('abort', onAbort)
        if ((state.externalWon || !state.uiSettled) && !uiAbort.signal.aborted) {
          uiAbort.abort(new Error('ask_user_question answered externally'))
        }
        const cur = this.blockingQuestions.get(sessionId)
        if (cur) {
          cur.delete(callId)
          if (cur.size === 0) this.blockingQuestions.delete(sessionId)
        }
      }
    }, { prepend: true })
  }

  private async canSuspendForFeishu(sessionId: string): Promise<boolean> {
    const group = this.ctx.agentGroups.groupOf(brandString<SessionId>(sessionId))
    if (!group || await this.bindingsStore.isChatGroup(group.id)) return false
    const [metaMap, chats] = await Promise.all([
      this.modelLaunchStore.listGroupMetadata(),
      this.bindingsStore.listChats(),
    ])
    const meta = metaMap[group.id]
    if (!meta) return false
    const key = buildProjectKey(meta)
    return chats.some((c) => {
      const cMeta = metaMap[c.groupId]
      return cMeta !== undefined && buildProjectKey(cMeta) === key
    })
  }

  private mergePending(sid: string, sum: SessionSummary | undefined): readonly PendingQuestionSummary[] {
    const live = this.listBlockingQuestions(sid)
    const seen = new Set(live.map(q => q.callId))
    return [...live, ...extractPendingFromSummary(sum).filter(q => !seen.has(q.callId))]
  }

  listBlockingQuestions(sessionId: string): readonly PendingQuestionSummary[] {
    const sMap = this.blockingQuestions.get(sessionId)
    if (!sMap) return []
    return [...sMap.values()].map(e => ({
      callId: e.callId,
      state: 'blocking' as const,
      openedAt: e.openedAt,
      questions: e.questions.map(q => ({
        id: q.id,
        question: q.question,
        ...(q.options?.length ? { options: q.options.map(o => o.label) } : {}),
      })),
    }))
  }

  listAllBlockingQuestions(): readonly LiveBlockingQuestion[] {
    return [...this.blockingQuestions.values()].flatMap(m => [...m.values()])
  }

  answerBlockingQuestion(
    sessionId: string,
    input: {
      readonly callId?: string
      readonly answers?: readonly AskUserQuestionAnswerItem[]
      readonly textFallback?: string
    },
  ): { readonly resolved: boolean; readonly callId?: string; readonly error?: string } {
    const sMap = this.blockingQuestions.get(sessionId)
    const trimmedCallId = input.callId?.trim() ?? ''
    const entry = sMap
      ? (trimmedCallId ? sMap.get(trimmedCallId) : [...sMap.values()].at(-1))
      : undefined
    if (!entry) return { resolved: false }

    const byId = new Map((input.answers ?? []).map(a => [a.id, a]))
    const fb = (input.textFallback ?? '').trim()
    const finalAnswers: AskUserQuestionAnswerItem[] = []
    for (const q of entry.questions) {
      const exact = byId.get(q.id)
      if (exact) {
        finalAnswers.push({
          id: q.id,
          selected: [...exact.selected],
          ...(exact.custom !== undefined ? { custom: exact.custom } : {}),
        })
      } else if (fb) {
        const hit = q.options?.find(o => o.label.trim().toLowerCase() === fb.toLowerCase())
        finalAnswers.push(hit ? { id: q.id, selected: [hit.label] } : { id: q.id, selected: [], custom: fb })
      } else {
        return { resolved: false, callId: entry.callId, error: `missing answer for question '${q.id}'` }
      }
    }
    entry.resolve({ answers: finalAnswers })
    return { resolved: true, callId: entry.callId }
  }

  async listActiveProjects(): Promise<readonly ActiveProjectSummary[]> {
    const [metaMap, chats] = await Promise.all([
      this.modelLaunchStore.listGroupMetadata(),
      this.bindingsStore.listChats(),
    ])
    const activeIds = new Set(this.ctx.agentGroups.list().map(g => g.id))
    const chatByGid = new Map(chats.map(c => [c.groupId, c]))
    const map = new Map<string, {
      projectKey: string
      project: ProjectIdentity
      projectLabel: string
      groupCount: number
      boundChatId?: string | undefined
      boundChatLabel?: string | undefined
      boundChatUpdatedAt?: number | undefined
    }>()
    for (const [gid, meta] of Object.entries(metaMap)) {
      if (!activeIds.has(gid)) continue
      const project: ProjectIdentity = { model: meta.model, version: meta.version, hardware: meta.hardware }
      const key = buildProjectKey(project)
      const ch = chatByGid.get(gid)
      const cur = map.get(key)
      if (cur) {
        cur.groupCount++
        if (ch && (cur.boundChatUpdatedAt === undefined || ch.updatedAt > cur.boundChatUpdatedAt)) {
          cur.boundChatId = ch.chatId
          cur.boundChatLabel = ch.chatLabel
          cur.boundChatUpdatedAt = ch.updatedAt
        }
      } else {
        const entry = {
          projectKey: key,
          project,
          projectLabel: formatProjectLabel(project),
          groupCount: 1,
          ...(ch ? { boundChatId: ch.chatId, boundChatUpdatedAt: ch.updatedAt } : {}),
          ...(ch?.chatLabel ? { boundChatLabel: ch.chatLabel } : {}),
        }
        map.set(key, entry)
      }
    }
    return [...map.values()].map(item => ({
      projectKey: item.projectKey,
      project: item.project,
      projectLabel: item.projectLabel,
      groupCount: item.groupCount,
      ...(item.boundChatId ? { boundChatId: item.boundChatId } : {}),
      ...(item.boundChatLabel ? { boundChatLabel: item.boundChatLabel } : {}),
    }))
  }

  async buildScopeSnapshot(selector: ScopeSelectorInput, signal?: AbortSignal): Promise<ScopeSnapshot | undefined> {
    const [metaMap, chats, listRes] = await Promise.all([
      this.modelLaunchStore.listGroupMetadata(),
      this.bindingsStore.listChats(),
      this.ctx.sessionController.list({}, signal ?? new AbortController().signal),
    ])
    const allGroups = this.ctx.agentGroups.list()
    const groupById = new Map(allGroups.map(g => [g.id, g]))
    const chatById = new Map(chats.map(c => [c.chatId, c]))
    const chatByGid = new Map(chats.map(c => [c.groupId, c]))

    let directChat = selector.chatId ? chatById.get(selector.chatId.trim()) : undefined
    const curGroup = (directChat ? groupById.get(directChat.groupId) : undefined)
      ?? (selector.groupId ? groupById.get(selector.groupId.trim()) : undefined)
      ?? (selector.sessionId
        ? this.ctx.agentGroups.groupOf(brandString<SessionId>(selector.sessionId.trim()))
        : undefined)
    if (!directChat && curGroup) directChat = chatByGid.get(curGroup.id)

    let project: ProjectIdentity | undefined
    let projectKey: string | undefined
    if (selector.project) {
      project = normalizeProjectIdentity(selector.project)
      projectKey = buildProjectKey(project)
    } else if (selector.projectKey) {
      const targetKey = selector.projectKey.trim().toLowerCase()
      const matched = Object.values(metaMap).find(item => buildProjectKey(item).toLowerCase() === targetKey)
      if (matched) {
        project = { model: matched.model, version: matched.version, hardware: matched.hardware }
        projectKey = buildProjectKey(project)
      }
    } else if (curGroup) {
      const curMeta = metaMap[curGroup.id]
      if (curMeta) {
        project = { model: curMeta.model, version: curMeta.version, hardware: curMeta.hardware }
        projectKey = buildProjectKey(project)
      }
    }
    if (!projectKey && !curGroup && !selector.sessionId) return undefined

    let targetGroups: readonly AgentGroupRecord[] = []
    if (projectKey) {
      targetGroups = allGroups.filter((g) => {
        const m = metaMap[g.id]
        return m !== undefined && buildProjectKey(m) === projectKey
      })
    } else if (curGroup) {
      targetGroups = [curGroup]
    }

    // 多群同项目时按 updatedAt DESC 统一选最新活跃群（群主会话自身仍优先 directChat）
    const scopeChat = directChat ?? pickMostRecentChat(targetGroups.map(g => chatByGid.get(g.id)))
    const sumById = new Map<string, SessionSummary>(listRes.items.map(i => [i.sessionId, i]))
    const archived = new Set<string>(this.ctx.workspaceRegistry.archivedSessionIds)
    const workspaces = this.ctx.workspaceRegistry.list()
    const creators = targetGroups.map(g => g.creator).filter((c): c is string => Boolean(c))
    const profiles = creators.length ? await this.avatarCache.getProfiles(creators) : {}

    const groups: ScopeGroupEntry[] = await Promise.all(targetGroups.map(async (g) => {
      const isChatGroup = chatByGid.has(g.id)
      const urlOpts = metaMap[g.id] ? { template: 'modellaunch' as const } : undefined
      const sessions: ScopeSessionEntry[] = g.sessionIds
        .filter(id => !archived.has(id))
        .map((sid): ScopeSessionEntry => {
          const sum = sumById.get(sid)
          const pendingQuestions = this.mergePending(sid, sum)
          const running = sum?.running === true
          const status: ProjectSessionStatus = pendingQuestions.length
            ? 'waiting_question'
            : (running ? 'running' : 'idle')
          const title = extractTitle(sum)
          const excerpt = this.sessionCache.get(sid)?.excerpt
          return {
            sessionId: sid,
            ...(title ? { title } : {}),
            status,
            running,
            updatedAt: sum?.updatedAt ?? 0,
            isCurrent: selector.sessionId === sid,
            webUrl: buildSessionWebUrl(this.baseUrl, sid, g.id, urlOpts),
            pendingQuestions,
            ...(excerpt ? { latestAssistantExcerpt: excerpt } : {}),
          }
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)

      const runInfo = isChatGroup ? undefined : await readGroupRunInfo(g, workspaces)
      const creatorName = g.creator ? profiles[g.creator]?.name : undefined
      const status: ProjectSessionStatus = sessions.some(s => s.status === 'waiting_question')
        ? 'waiting_question'
        : (sessions.some(s => s.status === 'running') ? 'running' : 'idle')
      const latest = sessions[0]
      return {
        groupId: g.id,
        name: g.name,
        isChatGroup,
        ...(g.creator ? { creator: g.creator } : {}),
        ...(creatorName ? { creatorName } : {}),
        status,
        ...(g.dirName ? { dirName: g.dirName } : {}),
        ...(runInfo ? { runInfo } : {}),
        ...(latest ? { latestSessionId: latest.sessionId } : {}),
        ...(latest?.title ? { latestSessionTitle: latest.title } : {}),
        sessions,
      }
    }))

    groups.sort((a, b) => {
      if (a.isChatGroup !== b.isChatGroup) return a.isChatGroup ? 1 : -1
      return (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0)
    })

    const fallbackKey = scopeChat
      ? `chat:${scopeChat.chatId}`
      : (curGroup ? `group:${curGroup.id}` : `session:${selector.sessionId ?? ''}`)
    return {
      scopeKey: projectKey ?? fallbackKey,
      ...(projectKey ? { projectKey } : {}),
      ...(project ? { project } : {}),
      ...(selector.sessionId ? { currentSessionId: selector.sessionId } : {}),
      ...(curGroup ? { currentGroupId: curGroup.id, currentGroupName: curGroup.name } : {}),
      ...(scopeChat ? { chat: scopeChat } : {}),
      groups,
      generatedAt: this.now(),
    }
  }

  /** 构建指定会话的全量实时上下文 Markdown（用于外部主动查看或测试）。 */
  async buildPromptContextForSession(sessionId: string, signal?: AbortSignal): Promise<string> {
    const snapshot = (await this.buildScopeSnapshot({ sessionId }, signal)) ?? {
      scopeKey: `session:${sessionId}`,
      currentSessionId: sessionId,
      groups: [],
      generatedAt: this.now(),
    }
    const [{ messages, excerpts }, activeProjects] = await Promise.all([
      this.collectMessagesAndExcerpts(snapshot, { limit: DEFAULT_HUMAN_MESSAGE_LIMIT }),
      snapshot.project ? Promise.resolve(undefined) : this.listActiveProjects(),
    ])
    return renderScopeContextMarkdown(snapshot, messages, {
      excerpts,
      ...(activeProjects ? { activeProjects } : {}),
    })
  }

  async collectHumanMessages(
    snapshot: ScopeSnapshot,
    options?: { readonly limit?: number; readonly beforeMs?: number; readonly includeFeishu?: boolean },
  ): Promise<readonly HumanMessageEntry[]> {
    return (await this.collectMessagesAndExcerpts(snapshot, options)).messages
  }

  private async collectMessagesAndExcerpts(
    snapshot: ScopeSnapshot,
    options?: { readonly limit?: number; readonly beforeMs?: number; readonly includeFeishu?: boolean },
  ) {
    const limit = Math.max(1, Math.min(options?.limit ?? DEFAULT_HUMAN_MESSAGE_LIMIT, MAX_HUMAN_MESSAGE_LIMIT))
    const chat = (options?.includeFeishu ?? true) && snapshot.chat?.chatType === 'group'
      ? snapshot.chat
      : undefined
    const [dsh, feishu] = await Promise.all([
      this.collectDshFacts(snapshot),
      chat
        ? this.collectFeishuMessages(chat, Math.max(limit, DEFAULT_HUMAN_MESSAGE_LIMIT))
        : Promise.resolve<readonly HumanMessageEntry[]>([]),
    ])
    return {
      messages: mergeAndDedupeHumanMessages(dsh.messages, feishu, limit, options?.beforeMs),
      excerpts: dsh.excerpts,
    }
  }

  async readSessionDigest(
    rawSessionId: string,
    options?: { readonly maxTurns?: number; readonly signal?: AbortSignal },
  ): Promise<SessionDigestResult | undefined> {
    const sid = brandString<SessionId>(rawSessionId.trim())
    const events = await this.readSessionEventsSafe(sid, options?.signal)
    if (!events) return undefined

    const group = this.ctx.agentGroups.groupOf(sid)
    const listRes = await this.ctx.sessionController.list({}, options?.signal ?? new AbortController().signal)
    const sum = listRes.items.find(i => i.sessionId === sid)
    const pendingQuestions = this.mergePending(sid, sum)
    const turns: SessionDigestTurn[] = []
    let cur: {
      ts?: number
      userText: string
      sender?: string
      isInternal: boolean
      tools: Set<string>
      replies: string[]
    } | undefined

    const flush = (): void => {
      if (!cur) return
      turns.push({
        turnIndex: turns.length + 1,
        ...(cur.ts ? { timestamp: cur.ts } : {}),
        userText: trunc(cur.userText, 800, `会话 ${sid}`).text,
        ...(cur.sender ? { sender: cur.sender } : {}),
        isInternalPerception: cur.isInternal,
        toolsUsed: [...cur.tools],
        assistantText: trunc(cur.replies.at(-1) ?? '', 1200, `会话 ${sid}`).text,
      })
      cur = undefined
    }

    for (const ev of events) {
      if (ev.type === 'user/message' && ev.data.source.kind === 'user') {
        flush()
        const raw = extractText(ev.data.content)
        const p = parseDshUserMessageText(raw)
        const rawSender = 'sender' in ev.data.source && typeof ev.data.source.sender === 'string'
          ? ev.data.source.sender.trim() || undefined
          : undefined
        const sender = p.feishuSenderName ?? rawSender
        cur = {
          ts: parseTimeMs(ev.time),
          userText: p.isInternal ? raw.trim() : p.cleanText,
          ...(sender ? { sender } : {}),
          isInternal: p.isInternal,
          tools: new Set(),
          replies: [],
        }
      } else if (ev.type === 'tool/call' && cur && ev.data.name) {
        cur.tools.add(ev.data.name)
      } else if (ev.type === 'assistant/message' && cur) {
        const t = extractText(ev.data.message.content).trim()
        if (t) cur.replies.push(t)
      }
    }
    flush()

    const title = extractTitle(sum)
    const status: ProjectSessionStatus = pendingQuestions.length
      ? 'waiting_question'
      : (sum?.running ? 'running' : 'idle')
    const maxTurns = Math.max(1, Math.min(options?.maxTurns ?? 10, 50))
    return {
      sessionId: sid,
      ...(title ? { title } : {}),
      ...(group ? { groupId: group.id, groupName: group.name } : {}),
      status,
      totalTurns: turns.length,
      turns: turns.slice(-maxTurns),
      pendingQuestions,
    }
  }

  private async collectFeishuMessages(chat: ChatGroupLink, limit: number): Promise<readonly HumanMessageEntry[]> {
    const cached = this.chatCache.get(chat.chatId)
    let raw: readonly FeishuChatRawMessage[]
    if (cached && this.now() - cached.fetchedAt <= CHAT_SWR_MS) {
      raw = cached.messages
    } else {
      let flight = this.chatInFlight.get(chat.chatId)
      if (!flight) {
        flight = this.chatFetcher({
          chatId: chat.chatId,
          ...(chat.botmuxSessionId ? { botmuxSessionId: chat.botmuxSessionId } : {}),
          limit,
        })
          .then((msgs) => {
            this.chatCache.set(chat.chatId, { fetchedAt: this.now(), messages: msgs })
            return msgs
          })
          .catch(() => cached?.messages ?? [])
          .finally(() => { this.chatInFlight.delete(chat.chatId) })
        this.chatInFlight.set(chat.chatId, flight)
      }
      raw = await flight
    }
    return raw.map((item, idx) => {
      const hint = item.messageId ? `飞书群消息 ${item.messageId}` : '飞书群'
      const { text, truncated } = trunc(item.text, MAX_SINGLE_MESSAGE_CHARS, hint)
      return {
        id: item.messageId ? `feishu:${item.messageId}` : `feishu:${chat.chatId}:${item.timestamp}:${idx}`,
        timestamp: item.timestamp,
        timeText: fmtClock(item.timestamp),
        sender: item.sender,
        source: '飞书群',
        sourceKind: 'feishu' as const,
        text,
        truncated,
        ...(item.messageId ? { feishuMessageId: item.messageId } : {}),
        ...(item.mentionsBot !== undefined ? { mentionsBot: item.mentionsBot } : {}),
      }
    })
  }

  private async collectDshFacts(snapshot: ScopeSnapshot) {
    const tasks = snapshot.groups.flatMap(g => g.sessions.slice(0, 12).map(s => this.readSessionFacts(s, g)))
    const results = await Promise.all(tasks)
    const messages: HumanMessageEntry[] = []
    const excerpts = new Map<string, AssistantExcerpt>()
    for (const r of results) {
      messages.push(...r.messages)
      if (r.excerpt) excerpts.set(r.sessionId, r.excerpt)
    }
    const actors = [...new Set(messages.map(m => m.sender).filter(s => /^[a-zA-Z0-9._-]+$/u.test(s)))]
    if (!actors.length) return { messages, excerpts }
    const profiles = await this.avatarCache.getProfiles(actors)
    return {
      messages: messages.map((m) => {
        const cnName = profiles[m.sender]?.name
        return cnName ? { ...m, sender: cnName } : m
      }),
      excerpts,
    }
  }

  private async readSessionFacts(session: ScopeSessionEntry, group: ScopeGroupEntry): Promise<SessionFactsOut> {
    const sid = brandString<SessionId>(session.sessionId)
    const live = this.ctx.sessions.get(sid)
    const versionKey = live ? `live:${String(live.seq)}` : `cold:${String(session.updatedAt)}`
    let cached = this.sessionCache.get(session.sessionId)
    if (!cached || cached.versionKey !== versionKey) {
      const events = await this.readSessionEventsSafe(sid)
      if (!events) return { sessionId: session.sessionId, messages: [] }
      const out: Omit<HumanMessageEntry, 'source' | 'groupId' | 'groupName'>[] = []
      let excerpt: AssistantExcerpt | undefined
      for (const ev of events) {
        if (ev.type === 'assistant/message') {
          const t = extractText(ev.data.message.content).replace(/\s+/gu, ' ').trim()
          if (t) {
            const ts = parseTimeMs(ev.time)
            excerpt = {
              text: trunc(t, MAX_ASSISTANT_EXCERPT_CHARS).text,
              timestamp: ts,
              timeText: fmtClock(ts, true),
            }
          }
          continue
        }
        if (ev.type !== 'user/message' || ev.data.source.kind !== 'user') continue
        const rpcId = 'rpcId' in ev.data.source && typeof ev.data.source.rpcId === 'string'
          ? ev.data.source.rpcId
          : ''
        if (rpcId.startsWith('proj-sup-')) continue
        const p = parseDshUserMessageText(extractText(ev.data.content))
        if (p.isInternal || !p.cleanText) continue
        const ts = parseTimeMs(ev.time)
        const rawSender = 'sender' in ev.data.source && typeof ev.data.source.sender === 'string'
          ? ev.data.source.sender.trim()
          : ''
        const { text, truncated } = trunc(p.cleanText, MAX_SINGLE_MESSAGE_CHARS, `会话 ${session.sessionId}`)
        out.push({
          id: `dsh:${session.sessionId}:${String(ev.seq)}`,
          timestamp: ts,
          timeText: fmtClock(ts),
          sender: p.feishuSenderName ?? (rawSender || group.creatorName || group.creator || '用户'),
          sourceKind: 'dsh',
          text,
          truncated,
          ...(p.feishuMessageId ? { feishuMessageId: p.feishuMessageId } : {}),
          sessionId: session.sessionId,
        })
      }
      cached = { versionKey, messages: out, ...(excerpt ? { excerpt } : {}) }
      if (this.sessionCache.size >= MAX_CACHE) {
        const oldest = this.sessionCache.keys().next().value
        if (oldest !== undefined) this.sessionCache.delete(oldest)
      }
      this.sessionCache.set(session.sessionId, cached)
    }
    return {
      sessionId: session.sessionId,
      messages: cached.messages.map(m => ({
        ...m,
        source: `DSH·${group.name}`,
        groupId: group.groupId,
        groupName: group.name,
      })),
      ...(cached.excerpt ? { excerpt: cached.excerpt } : {}),
    }
  }

  private async readSessionEventsSafe(
    sessionId: SessionId,
    signal?: AbortSignal,
  ): Promise<readonly SessionEvent[] | undefined> {
    const live = this.ctx.sessions.get(sessionId)
    if (live) return live.readEvents().catch(() => undefined)
    try {
      const obs = await this.ctx.sessionQuery.observeSession(sessionId, {
        ...(signal ? { signal } : {}),
        projectionMode: 'none',
      })
      try {
        return await obs.data.readEvents()
      } finally {
        obs[Symbol.dispose]()
      }
    } catch {
      return undefined
    }
  }
}
