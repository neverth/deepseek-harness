/**
 * 极简零误报项目感知引擎（仅保留 2 个确定性硬触发，0 关键词正则、0 假死启发式）。
 *
 * - 感知 2：监听子会话结束/报错/提问，严格自排除飞书直连分组与 subagent，按目标 `chatGroupId` 12s 去抖合并投递；
 * - 感知 3：每 60s 纯内存时间戳检查 ① 到点提醒（一次性落盘 `notifiedAt`）与 ② 阻塞提问超 10 分钟（一次性 Set）；
 *   `dryRun` 严格只读不修改任何状态。
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ModelLaunchViewStore } from './model-launch-store.ts'
import { buildProjectKey, formatProjectLabel, type ProjectBindingsStore } from './project-bindings.ts'
import type { ProjectContextService } from './project-context.ts'
import type { ChatGroupLink } from './shared.ts'

function envMs(key: string, fallback: number): number {
  const raw = process.env[key]?.trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback
}

function fmtQs(
  qs: readonly { id?: string; question?: string; options?: readonly { label?: string }[] }[],
): string {
  return qs
    .map((q) => {
      const opts = (q.options ?? []).map(o => o.label ?? '').filter(Boolean)
      const optPart = opts.length > 0 ? ` [选项: ${opts.join(' / ')}]` : ''
      return `${q.id ? `${q.id}: ` : ''}${q.question ?? ''}${optPart}`
    })
    .filter(Boolean)
    .join('；')
}

export type ChildSessionEventKind = 'completed' | 'error' | 'ask_user_question'

export interface ChildSessionSignal {
  readonly kind: ChildSessionEventKind
  readonly sessionId: string
  readonly groupId: string
  readonly groupName: string
  readonly projectLabel: string
  readonly targetGroupId: string
  readonly targetChat: ChatGroupLink
  readonly occurredAt: number
  readonly detail?: string
  readonly callId?: string
}

export interface PatrolFinding {
  readonly kind: 'reminder_due' | 'question_timeout'
  readonly targetGroupId: string
  readonly summary: string
  readonly reminderId?: string
  readonly callId?: string
}

export interface PatrolCheckReport {
  readonly checkedAt: number
  readonly findings: readonly PatrolFinding[]
  readonly triggeredGroups: readonly string[]
  readonly dryRun: boolean
}

export type ResolveGroupSessionFn = (
  groupId: string,
  chat?: ChatGroupLink,
) => Promise<{ readonly dshSessionId: string; readonly groupId: string }>

export interface ProjectSupervisorOptions {
  readonly debounceMs?: number
  readonly patrolIntervalMs?: number
  readonly questionTimeoutMs?: number
  readonly now?: () => number
  readonly startTimer?: boolean
}

export class ProjectSupervisor {
  private readonly debounceMs: number
  private readonly patrolIntervalMs: number
  private readonly questionTimeoutMs: number
  private readonly now: () => number
  private readonly runningState = new Map<string, boolean>()
  private readonly notifiedAsks = new Map<string, number>()
  private readonly notifiedTimeouts = new Set<string>()
  private readonly batches = new Map<
    string,
    { readonly signals: ChildSessionSignal[]; timer: ReturnType<typeof setTimeout> }
  >()

  private patrolTimer: ReturnType<typeof setInterval> | undefined
  private unsubBlocking: (() => void) | undefined
  private lastPatrolReport: PatrolCheckReport | undefined
  private totalPerception2Dispatches = 0
  private totalPerception3Dispatches = 0
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly modelLaunchStore: ModelLaunchViewStore,
    private readonly bindingsStore: ProjectBindingsStore,
    private readonly contextService: ProjectContextService,
    private readonly resolveGroupSession: ResolveGroupSessionFn,
    options?: ProjectSupervisorOptions,
  ) {
    this.debounceMs = options?.debounceMs ?? envMs('DSH_PROJECT_SUPERVISOR_DEBOUNCE_MS', 12_000)
    this.patrolIntervalMs = options?.patrolIntervalMs ?? envMs('DSH_PROJECT_SUPERVISOR_PATROL_MS', 60_000)
    this.questionTimeoutMs = options?.questionTimeoutMs
      ?? envMs('DSH_PROJECT_QUESTION_TIMEOUT_MS', 10 * 60 * 1000)
    this.now = options?.now ?? (() => Date.now())
    this.attachListeners()

    if (options?.startTimer !== false && this.patrolIntervalMs > 0) {
      this.patrolTimer = setInterval(() => {
        if (this.disposed) return
        void this.runPatrolOnce({ dryRun: false }).catch((err: unknown) => {
          this.ctx.logger.warn(`project-supervisor patrol error: ${String(err)}`)
        })
      }, this.patrolIntervalMs)
      this.patrolTimer.unref()
    }
    this.ctx.effect(() => () => { this.dispose() }, 'personal.projectSupervisorDispose')
  }

  getStatus(): Record<string, unknown> {
    return {
      debounceMs: this.debounceMs,
      patrolIntervalMs: this.patrolIntervalMs,
      questionTimeoutMs: this.questionTimeoutMs,
      pendingDebounceGroups: [...this.batches.keys()],
      totalPerception2Dispatches: this.totalPerception2Dispatches,
      totalPerception3Dispatches: this.totalPerception3Dispatches,
      lastPatrolReport: this.lastPatrolReport ?? null,
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.patrolTimer !== undefined) {
      clearInterval(this.patrolTimer)
      this.patrolTimer = undefined
    }
    if (this.unsubBlocking !== undefined) {
      this.unsubBlocking()
      this.unsubBlocking = undefined
    }
    for (const batch of this.batches.values()) clearTimeout(batch.timer)
    this.batches.clear()
  }

  private attachListeners(): void {
    this.ctx.on('api-session/status', (sid, running) => {
      const prev = this.runningState.get(sid)
      this.runningState.set(sid, running)
      if (prev === true && !running) void this.enqueueChildSignal(sid, 'completed')
    })

    this.ctx.on('api-session/error', (sid, msg) => {
      void this.enqueueChildSignal(sid, 'error', msg)
    })

    this.ctx.on('session/event', (session, ev) => {
      if (ev.type !== 'tool/call' || ev.data.name !== 'ask_user_question') return
      let summary = ''
      try {
        const parsed = JSON.parse(ev.data.arguments) as {
          questions?: { id?: string; question?: string; options?: { label?: string }[] }[]
        }
        summary = fmtQs(parsed.questions ?? [])
      } catch {
        summary = ev.data.arguments.slice(0, 200)
      }
      this.enqueueAskOnce(session.id, ev.data.callId, summary)
    }, { global: true })

    this.unsubBlocking = this.contextService.onBlockingQuestionOpened((entry) => {
      this.enqueueAskOnce(entry.sessionId, entry.callId, fmtQs(entry.questions))
    })
  }

  private enqueueAskOnce(sessionId: string, callId: string, summary: string): void {
    const key = `${sessionId}:${callId}`
    const now = this.now()
    if ((this.notifiedAsks.get(key) ?? -Infinity) > now - 60_000) return
    this.notifiedAsks.set(key, now)
    if (this.notifiedAsks.size > 200) {
      const oldest = this.notifiedAsks.keys().next().value
      if (oldest !== undefined) this.notifiedAsks.delete(oldest)
    }
    void this.enqueueChildSignal(sessionId, 'ask_user_question', summary, callId)
  }

  private async findProjectChatTarget(sessionId: string) {
    const sid = brandString<SessionId>(sessionId)
    if (this.ctx.sessions.get(sid)?.header.origin === 'subagent') return undefined
    const group = this.ctx.agentGroups.groupOf(sid)
    if (!group || await this.bindingsStore.isChatGroup(group.id)) return undefined

    const [metaMap, chats] = await Promise.all([
      this.modelLaunchStore.listGroupMetadata(),
      this.bindingsStore.listChats(),
    ])
    const meta = metaMap[group.id]
    if (!meta) return undefined
    const key = buildProjectKey(meta)
    const activeIds = new Set(this.ctx.agentGroups.list().map(g => g.id))
    const chat = chats.find((c) => {
      const cMeta = metaMap[c.groupId]
      return c.groupId !== group.id && activeIds.has(c.groupId) && cMeta !== undefined && buildProjectKey(cMeta) === key
    })
    return chat
      ? { groupId: group.id, groupName: group.name, projectLabel: formatProjectLabel(meta), chat }
      : undefined
  }

  /** 感知 2 入队：按目标 `chatGroupId` 去抖合并。 */
  async enqueueChildSignal(
    sessionId: string,
    kind: ChildSessionEventKind,
    detail?: string,
    callId?: string,
  ): Promise<boolean> {
    if (this.disposed) return false
    const target = await this.findProjectChatTarget(sessionId)
    if (!target) return false
    const sig: ChildSessionSignal = {
      kind,
      sessionId,
      groupId: target.groupId,
      groupName: target.groupName,
      projectLabel: target.projectLabel,
      targetGroupId: target.chat.groupId,
      targetChat: target.chat,
      occurredAt: this.now(),
      ...(detail?.trim() ? { detail: detail.trim().slice(0, 400) } : {}),
      ...(callId ? { callId } : {}),
    }
    const key = target.chat.groupId
    const arm = () => {
      const t = setTimeout(() => { void this.flushBatch(key) }, this.debounceMs)
      t.unref()
      return t
    }
    const existing = this.batches.get(key)
    if (existing) {
      existing.signals.push(sig)
      clearTimeout(existing.timer)
      existing.timer = arm()
    } else {
      this.batches.set(key, { signals: [sig], timer: arm() })
    }
    return true
  }

  private async flushBatch(targetGroupId: string): Promise<void> {
    const batch = this.batches.get(targetGroupId)
    this.batches.delete(targetGroupId)
    const first = batch?.signals[0]
    if (this.disposed || !batch || !first) return

    const snippets = new Map<string, string>()
    for (const sid of [...new Set(batch.signals.map(s => s.sessionId))].slice(0, 4)) {
      const digest = await this.contextService.readSessionDigest(sid, { maxTurns: 1 }).catch(() => undefined)
      const text = digest?.turns.at(-1)?.assistantText
      if (text) snippets.set(sid, text.slice(0, 200).replace(/\r?\n/gu, ' '))
    }

    const lines = [`[系统感知:子会话结果] 项目「${first.projectLabel}」下子会话产生新进展：`]
    for (const s of batch.signals) {
      const kindLabel = s.kind === 'ask_user_question'
        ? '待人拍板提问'
        : (s.kind === 'error' ? '异常报错' : '执行完成')
      const callPart = s.callId ? `，callId=${s.callId}` : ''
      const detailPart = s.detail ? `：${s.detail}` : ''
      lines.push(`- 分组「${s.groupName}」（sessionId=${s.sessionId}）→ ${kindLabel}${callPart}${detailPart}`)
      const snip = snippets.get(s.sessionId)
      if (snip) lines.push(`  - 最新回复摘录：${snip}`)
    }
    await this.deliver(targetGroupId, first.targetChat, lines.join('\n'))
    this.totalPerception2Dispatches++
  }

  /** 感知 3：纯内存时间戳检查 ① 到点提醒（一次性）② 阻塞提问超 10 分钟（一次性）；`dryRun` 严格只读。 */
  async runPatrolOnce(options?: {
    readonly groupId?: string
    readonly chatId?: string
    readonly dryRun?: boolean
    readonly nowMs?: number
  }): Promise<PatrolCheckReport> {
    const now = options?.nowMs ?? this.now()
    const dryRun = options?.dryRun === true
    const fGid = options?.groupId?.trim() || undefined
    const fCid = options?.chatId?.trim() || undefined
    const [openReminders, chats] = await Promise.all([
      this.bindingsStore.listReminders({ status: 'open' }),
      this.bindingsStore.listChats(),
    ])
    const chatById = new Map(chats.map(c => [c.chatId, c]))
    const chatByGid = new Map(chats.map(c => [c.groupId, c]))
    const findings: PatrolFinding[] = []
    const triggered = new Set<string>()

    for (const r of openReminders) {
      if (r.notifiedAt !== undefined || now < r.dueAt) continue
      const chat = (r.chatId ? chatById.get(r.chatId) : undefined) ?? chatByGid.get(r.groupId)
      const targetGroupId = chat?.groupId ?? r.groupId
      if (fGid && targetGroupId !== fGid && r.groupId !== fGid) continue
      if (fCid && (chat?.chatId ?? r.chatId) !== fCid) continue
      const summary = `「${r.title}」${r.owner ? `（负责人：${r.owner}）` : ''}${r.note ? ` — ${r.note}` : ''}`
      findings.push({ kind: 'reminder_due', targetGroupId, summary, reminderId: r.id })
      triggered.add(targetGroupId)
      if (!dryRun) {
        await this.bindingsStore.markReminderNotified(r.id, now)
        await this.deliver(targetGroupId, chat, `[系统感知:到点提醒] ${summary}`)
        this.totalPerception3Dispatches++
      }
    }

    for (const q of this.contextService.listAllBlockingQuestions()) {
      const qKey = `${q.sessionId}:${q.callId}`
      if (this.notifiedTimeouts.has(qKey) || now - q.openedAt < this.questionTimeoutMs) continue
      const target = await this.findProjectChatTarget(q.sessionId)
      if (!target) continue
      if ((fGid && target.chat.groupId !== fGid) || (fCid && target.chat.chatId !== fCid)) continue
      const mins = Math.round((now - q.openedAt) / 60_000)
      const summary = `分组「${target.groupName}」（sessionId=${q.sessionId}, callId=${q.callId}）待拍板提问已挂起 ${mins} 分钟：${fmtQs(q.questions)}`
      findings.push({ kind: 'question_timeout', targetGroupId: target.chat.groupId, summary, callId: q.callId })
      triggered.add(target.chat.groupId)
      if (!dryRun) {
        this.notifiedTimeouts.add(qKey)
        if (this.notifiedTimeouts.size > 500) {
          const oldest = this.notifiedTimeouts.values().next().value
          if (oldest !== undefined) this.notifiedTimeouts.delete(oldest)
        }
        await this.deliver(target.chat.groupId, target.chat, `[系统感知:待拍板超时] ${summary}`)
        this.totalPerception3Dispatches++
      }
    }

    const report: PatrolCheckReport = {
      checkedAt: now,
      findings,
      triggeredGroups: [...triggered],
      dryRun,
    }
    if (!dryRun) this.lastPatrolReport = report
    return report
  }

  private async deliver(targetGroupId: string, chat: ChatGroupLink | undefined, text: string): Promise<void> {
    try {
      const { dshSessionId } = await this.resolveGroupSession(targetGroupId, chat)
      await this.ctx.sessionController.prompt(
        {
          requestId: brandString<SessionRequestId>(`proj-sup-${randomUUID()}`),
          sessionId: brandString<SessionId>(dshSessionId),
          mode: 'queue',
          content: [{ type: 'text', text }],
          clientTimeZone: 'Asia/Shanghai',
        },
        new AbortController().signal,
      )
    } catch (err: unknown) {
      this.ctx.logger.warn(`project-supervisor: deliver failed for ${targetGroupId}: ${String(err)}`)
    }
  }
}
