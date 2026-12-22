/**
 * 项目协同极简持久化存储（存储域 `personal_project_bindings`）。
 *
 * 仅保留 3 个硬字段：
 * 1. `nextCustomGroupSeq`：单调递增高水位，被删掉的 `custom:<n>` 永不复用；
 * 2. `chats`：飞书 `chatId <-> groupId` 唯一 1 对 1 映射（项目归属唯一真相源在 `modelLaunchStore`）；
 * 3. `reminders`：精确到点提醒（兼容迁移旧 `followups`）。
 */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { normalizeHardwareList, normalizeModelName } from './model-launch-scanner.ts'
import type { ModelLaunchViewStore } from './model-launch-store.ts'
import type { ChatGroupLink, ProjectIdentity, ProjectReminderRecord } from './shared.ts'

const P2P_FALLBACK_ID = 'p2p:default'

const chatLinkSchema = z.object({
  chatId: z.string().min(1).max(128),
  groupId: z.string().min(1).max(128),
  chatType: z.enum(['group', 'p2p']),
  chatLabel: z.string().max(256).optional(),
  larkAppId: z.string().max(128).optional(),
  botmuxSessionId: z.string().max(128).optional(),
  updatedAt: z.number().nonnegative(),
}).strict()

const reminderSchema = z.object({
  id: z.string().min(1).max(128),
  groupId: z.string().min(1).max(128),
  chatId: z.string().max(128).optional(),
  title: z.string().min(1).max(240),
  note: z.string().max(2000).optional(),
  owner: z.string().max(128).optional(),
  dueAt: z.number().nonnegative(),
  status: z.enum(['open', 'done']),
  notifiedAt: z.number().nonnegative().optional(),
  createdAt: z.number().nonnegative(),
}).strict()

/** 允许 looseObject 读取旧版持久化 JSON，首次加载平滑迁移并丢弃冗余表。 */
const stateSchema = z.looseObject({
  nextCustomGroupSeq: z.number().int().nonnegative().optional(),
  chats: z.record(z.string(), chatLinkSchema).optional(),
  reminders: z.record(z.string(), reminderSchema).optional(),
})

interface SlimState {
  readonly nextCustomGroupSeq: number
  readonly chats: Record<string, ChatGroupLink>
  readonly reminders: Record<string, ProjectReminderRecord>
}

const INITIAL_STATE: SlimState = {
  nextCustomGroupSeq: 1,
  chats: {},
  reminders: {},
}

export const personalProjectBindingsDomain = defineDomain({
  name: 'personal_project_bindings',
  version: 1,
  global: { schema: stateSchema, initial: INITIAL_STATE },
  tables: {},
})

export function normalizeProjectIdentity(input: {
  readonly model: string
  readonly version?: string
  readonly hardware: string
}): ProjectIdentity {
  const version = (input.version ?? '').trim() || 'default'
  const model = normalizeModelName(input.model, version)
  const hardware = normalizeHardwareList([input.hardware]) || input.hardware.trim()
  if (!model || !hardware) throw new Error('project model and hardware must be non-empty')
  return { model, version, hardware }
}

export function buildProjectKey(p: ProjectIdentity): string {
  return `${p.model.trim().toLowerCase()}|${p.version.trim().toLowerCase()}|${p.hardware.trim().toUpperCase()}`
}

export function formatProjectLabel(p: ProjectIdentity): string {
  return `${p.model} / ${p.version} / ${p.hardware}`
}

export function stripBotmuxSessionPrefix(raw: string | undefined): string | undefined {
  const s = (raw ?? '').trim()
  return s === '' ? undefined : (s.startsWith('session-') ? s.slice('session-'.length) : s)
}

export function parseCustomGroupNumber(groupId: string | undefined): number {
  const m = /^custom:(\d+)$/u.exec((groupId ?? '').trim())
  return m ? Number(m[1]) : 0
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

function maxSeq(ids: Iterable<string>): number {
  let max = 0
  for (const id of ids) {
    max = Math.max(max, parseCustomGroupNumber(id))
  }
  return max
}

function makeChatLink(raw: {
  chatId: string
  groupId: string
  chatType: 'group' | 'p2p'
  chatLabel?: string | undefined
  larkAppId?: string | undefined
  botmuxSessionId?: string | undefined
  updatedAt: number
}): ChatGroupLink {
  const bmx = stripBotmuxSessionPrefix(raw.botmuxSessionId)
  return chatLinkSchema.parse({
    chatId: raw.chatId,
    groupId: raw.groupId,
    chatType: raw.chatType,
    updatedAt: raw.updatedAt,
    ...(raw.chatLabel ? { chatLabel: raw.chatLabel } : {}),
    ...(raw.larkAppId ? { larkAppId: raw.larkAppId } : {}),
    ...(bmx ? { botmuxSessionId: bmx } : {}),
  })
}

export interface UpsertChatInput {
  readonly chatId: string
  readonly groupId: string
  readonly chatType: 'group' | 'p2p'
  readonly chatLabel?: string | undefined
  readonly larkAppId?: string | undefined
  readonly botmuxSessionId?: string | undefined
}

export interface AddReminderInput {
  readonly groupId: string
  readonly chatId?: string | undefined
  readonly title: string
  readonly note?: string | undefined
  readonly owner?: string | undefined
  readonly dueAt: number
}

export class ProjectBindingsStore {
  private pending: Promise<Domain<typeof personalProjectBindingsDomain>> | undefined
  private initialized = false
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly ctx: Context,
    private readonly modelLaunchStore?: ModelLaunchViewStore,
  ) {
    this.ctx.effect(
      () => () => this.pending?.then(d => d.close()),
      'personal.projectBindingsStoreClose',
    )
  }

  /** 单调递增分配下一个 `custom:<n>` 并落盘，已删编号永不复用。 */
  allocateCustomGroupId(existingIds: readonly string[] = []): Promise<string> {
    return this.mutate((state) => {
      const seen = maxSeq([
        ...existingIds,
        ...this.ctx.agentGroups.list().map(g => g.id),
        ...Object.values(state.chats).map(c => c.groupId),
      ])
      const seq = Math.max(state.nextCustomGroupSeq, seen + 1, 1)
      return { next: { ...state, nextCustomGroupSeq: seq + 1 }, result: `custom:${String(seq)}` }
    })
  }

  async getChatById(chatId: string): Promise<ChatGroupLink | undefined> {
    const key = chatId.trim()
    return key ? (await this.readState()).chats[key] : undefined
  }

  async getChatByGroupId(groupId: string): Promise<ChatGroupLink | undefined> {
    const gid = groupId.trim()
    if (!gid) return undefined
    const state = await this.readState()
    return Object.values(state.chats).find(c => c.groupId === gid)
  }

  async listChats(): Promise<readonly ChatGroupLink[]> {
    const state = await this.readState()
    return Object.values(state.chats).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async isChatGroup(groupId: string): Promise<boolean> {
    return (await this.getChatByGroupId(groupId)) !== undefined
  }

  upsertChat(input: UpsertChatInput): Promise<ChatGroupLink> {
    return this.mutate((state) => {
      const chatId = input.chatId.trim()
      const groupId = input.groupId.trim()
      if (!chatId || !groupId) throw new Error('chatId and groupId are required')
      const prev = state.chats[chatId]
      const rec = makeChatLink({
        chatId,
        groupId,
        chatType: input.chatType,
        updatedAt: Date.now(),
        chatLabel: optStr(input.chatLabel) ?? prev?.chatLabel,
        larkAppId: optStr(input.larkAppId) ?? prev?.larkAppId,
        botmuxSessionId: input.botmuxSessionId ?? prev?.botmuxSessionId,
      })
      const chats: Record<string, ChatGroupLink> = {}
      const dropFallback = input.chatType === 'p2p' && chatId !== P2P_FALLBACK_ID
      for (const [k, v] of Object.entries(state.chats)) {
        if (!dropFallback || k !== P2P_FALLBACK_ID) chats[k] = v
      }
      chats[chatId] = rec
      const nextSeq = Math.max(state.nextCustomGroupSeq, parseCustomGroupNumber(groupId) + 1)
      return { next: { ...state, nextCustomGroupSeq: nextSeq, chats }, result: rec }
    })
  }

  updateChatLabel(chatId: string, label: string): Promise<ChatGroupLink | undefined> {
    return this.mutate((state) => {
      const prev = state.chats[chatId.trim()]
      const clean = label.trim()
      if (!prev || !clean) return { result: undefined }
      const updated: ChatGroupLink = { ...prev, chatLabel: clean, updatedAt: Date.now() }
      return {
        next: { ...state, chats: { ...state.chats, [prev.chatId]: updated } },
        result: updated,
      }
    })
  }

  removeChat(chatId: string): Promise<boolean> {
    return this.mutate((state) => {
      const key = chatId.trim()
      if (!(key in state.chats)) return { result: false }
      const chats: Record<string, ChatGroupLink> = {}
      for (const [k, v] of Object.entries(state.chats)) {
        if (k !== key) chats[k] = v
      }
      return { next: { ...state, chats }, result: true }
    })
  }

  addReminder(input: AddReminderInput): Promise<ProjectReminderRecord> {
    return this.mutate((state) => {
      const groupId = input.groupId.trim()
      const title = input.title.trim()
      if (!groupId || !title) throw new Error('groupId and title are required')
      if (!Number.isFinite(input.dueAt) || input.dueAt <= 0) {
        throw new Error('dueAt must be a positive timestamp in ms')
      }
      const chatId = optStr(input.chatId)
      const note = optStr(input.note)
      const owner = optStr(input.owner)
      const rec: ProjectReminderRecord = reminderSchema.parse({
        id: `rem-${randomUUID().slice(0, 10)}`,
        groupId,
        title,
        dueAt: Math.trunc(input.dueAt),
        status: 'open',
        createdAt: Date.now(),
        ...(chatId ? { chatId } : {}),
        ...(note ? { note } : {}),
        ...(owner ? { owner } : {}),
      })
      return {
        next: { ...state, reminders: { ...state.reminders, [rec.id]: rec } },
        result: rec,
      }
    })
  }

  async listReminders(filter?: {
    readonly groupId?: string
    readonly chatId?: string
    readonly status?: 'open' | 'done'
  }): Promise<readonly ProjectReminderRecord[]> {
    const state = await this.readState()
    return Object.values(state.reminders)
      .filter(r => (
        (!filter?.groupId || r.groupId === filter.groupId)
        && (!filter?.chatId || r.chatId === filter.chatId)
        && (!filter?.status || r.status === filter.status)
      ))
      .sort((a, b) => a.dueAt - b.dueAt)
  }

  completeReminder(id: string): Promise<ProjectReminderRecord | undefined> {
    return this.mutate((state) => {
      const cur = state.reminders[id]
      if (!cur) return { result: undefined }
      const updated: ProjectReminderRecord = { ...cur, status: 'done' }
      return {
        next: { ...state, reminders: { ...state.reminders, [id]: updated } },
        result: updated,
      }
    })
  }

  markReminderNotified(id: string, ts = Date.now()): Promise<void> {
    return this.mutate((state) => {
      const cur = state.reminders[id]
      if (!cur) return { result: undefined }
      const updated: ProjectReminderRecord = { ...cur, notifiedAt: Math.trunc(ts) }
      return {
        next: { ...state, reminders: { ...state.reminders, [id]: updated } },
        result: undefined,
      }
    })
  }

  private asSlim(raw: unknown): SlimState {
    const r = isRec(raw) ? raw : {}
    const seq = typeof r.nextCustomGroupSeq === 'number' && r.nextCustomGroupSeq > 0
      ? Math.trunc(r.nextCustomGroupSeq)
      : 1
    return {
      nextCustomGroupSeq: seq,
      chats: isRec(r.chats) ? (r.chats as Record<string, ChatGroupLink>) : {},
      reminders: isRec(r.reminders) ? (r.reminders as Record<string, ProjectReminderRecord>) : {},
    }
  }

  private async readState(): Promise<SlimState> {
    const domain = await this.readyDomain()
    return this.asSlim(domain.global.get())
  }

  private mutate<T>(fn: (state: SlimState) => { next?: SlimState; result: T }): Promise<T> {
    const task = this.chain.then(async () => {
      const domain = await this.readyDomain()
      const { next, result } = fn(this.asSlim(domain.global.get()))
      if (next !== undefined) await domain.global.set(next)
      return result
    })
    this.chain = task.then(() => {}, () => {})
    return task
  }

  private async readyDomain(): Promise<Domain<typeof personalProjectBindingsDomain>> {
    const domain = await (this.pending ??= this.ctx.storageDomain.open(personalProjectBindingsDomain))
    if (!this.initialized) {
      this.initialized = true
      await this.migrateAndInitHighWater(domain)
    }
    return domain
  }

  /** 首次加载自动迁移旧格式 `chatChannels`/`bindings`/`p2pAssistantGroupId`/`followups`，丢弃冗余表并初始化高水位。 */
  private async migrateAndInitHighWater(
    domain: Domain<typeof personalProjectBindingsDomain>,
  ): Promise<void> {
    const raw = isRec(domain.global.get()) ? (domain.global.get() as Record<string, unknown>) : {}
    const legacyKeys = [
      'bindings',
      'chatChannels',
      'p2pAssistantGroupId',
      'followups',
      'patrolNotifiedAt',
      'migratedRoutes',
    ]
    const hasLegacy = legacyKeys.some(k => k in raw)
    const chats: Record<string, ChatGroupLink> = isRec(raw.chats)
      ? { ...(raw.chats as Record<string, ChatGroupLink>) }
      : {}
    const legacyGroupByKey = new Map<string, string>()

    const importChat = (entry: unknown, groupField: 'groupId' | 'assistantGroupId'): void => {
      if (!isRec(entry)) return
      const chatId = optStr(entry.chatId)
      const groupId = optStr(entry[groupField])
      if (!chatId || !groupId || chatId in chats) return
      const updatedAt = typeof entry.updatedAt === 'number' && entry.updatedAt >= 0
        ? entry.updatedAt
        : Date.now()
      chats[chatId] = makeChatLink({
        chatId,
        groupId,
        chatType: entry.chatType === 'p2p' ? 'p2p' : 'group',
        chatLabel: optStr(entry.chatLabel),
        larkAppId: optStr(entry.larkAppId),
        botmuxSessionId: optStr(entry.botmuxSessionId),
        updatedAt,
      })
    }

    if (isRec(raw.chatChannels)) {
      for (const entry of Object.values(raw.chatChannels)) {
        importChat(entry, 'groupId')
      }
    }
    if (isRec(raw.bindings)) {
      for (const [key, entry] of Object.entries(raw.bindings)) {
        const assistantGid = isRec(entry) ? optStr(entry.assistantGroupId) : undefined
        if (assistantGid !== undefined) legacyGroupByKey.set(key, assistantGid)
        importChat(entry, 'assistantGroupId')
      }
    }
    const legacyP2p = optStr(raw.p2pAssistantGroupId)
    if (legacyP2p && !Object.values(chats).some(c => c.chatType === 'p2p')) {
      chats[P2P_FALLBACK_ID] = makeChatLink({
        chatId: P2P_FALLBACK_ID,
        groupId: legacyP2p,
        chatType: 'p2p',
        chatLabel: '平台主助理',
        updatedAt: Date.now(),
      })
    }

    const reminders: Record<string, ProjectReminderRecord> = isRec(raw.reminders)
      ? { ...(raw.reminders as Record<string, ProjectReminderRecord>) }
      : {}
    if (isRec(raw.followups)) {
      for (const entry of Object.values(raw.followups)) {
        if (!isRec(entry)) continue
        const id = optStr(entry.id)
        const title = optStr(entry.title)
        const dueAt = typeof entry.dueAt === 'number' && entry.dueAt > 0 ? Math.trunc(entry.dueAt) : 0
        const chatId = optStr(entry.chatId)
        const projectKey = optStr(entry.projectKey) ?? ''
        const groupId = optStr(entry.groupId)
          ?? (chatId ? chats[chatId]?.groupId : undefined)
          ?? legacyGroupByKey.get(projectKey)
          ?? optStr(entry.projectKey)
        if (!id || !title || dueAt <= 0 || !groupId || id in reminders) continue
        const note = optStr(entry.note)
        const owner = optStr(entry.owner)
        const createdAt = typeof entry.createdAt === 'number' && entry.createdAt >= 0
          ? Math.trunc(entry.createdAt)
          : Date.now()
        const notifiedAt = typeof entry.notifiedAt === 'number' && entry.notifiedAt >= 0
          ? Math.trunc(entry.notifiedAt)
          : undefined
        reminders[id] = reminderSchema.parse({
          id,
          groupId,
          title,
          dueAt,
          status: entry.status === 'open' ? 'open' : 'done',
          createdAt,
          ...(chatId ? { chatId } : {}),
          ...(note ? { note } : {}),
          ...(owner ? { owner } : {}),
          ...(notifiedAt !== undefined ? { notifiedAt } : {}),
        })
      }
    }

    const mlIds = this.modelLaunchStore
      ? Object.keys(await this.modelLaunchStore.listGroupMetadata().catch(() => ({})))
      : []
    const seen = maxSeq([
      ...this.ctx.agentGroups.list().map(g => g.id),
      ...mlIds,
      ...Object.values(chats).map(c => c.groupId),
    ])
    const stored = typeof raw.nextCustomGroupSeq === 'number' && Number.isFinite(raw.nextCustomGroupSeq)
      ? Math.trunc(raw.nextCustomGroupSeq)
      : 0
    const nextCustomGroupSeq = Math.max(stored, seen + 1, 1)
    if (hasLegacy || nextCustomGroupSeq !== stored) {
      await domain.global.set({ nextCustomGroupSeq, chats, reminders })
    }
  }
}
