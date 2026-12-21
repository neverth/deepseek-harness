/**
 * 「模型上线」侧边栏视图的纯聚合、筛选与默认 3 项截断逻辑。
 *
 * 规则：
 * 1. 只收拢在 `metadataByGroupId` 中能识别到 `(model, version, hardware)` 的分组；
 * 2. 外层与外层内部均纯按最新活跃时间倒排（不设归档区、不设状态筛选）；
 * 3. 动态聚合每个外层、分组与单条会话涉及的发起人/参与人（去重保序）；
 * 4. 分组列表默认最多展示 3 个，但包含运行中会话或当前选中会话的分组始终保底露出；
 * 5. 搜索同时命中模型名、版本、硬件、分组名、会话标题、邮箱前缀及飞书中文名。
 */
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { CustomGroupMembership } from '../tree.ts'

/** 每个外层模型卡片下默认展示的分组条数上限（与会话默认 3 条一致）。 */
export const MODEL_LAUNCH_GROUP_LIMIT = 3

/** 与 `/api/personal/model-launch-view` 对齐的分组归属元数据。 */
export interface ModelLaunchMeta {
  readonly model: string
  readonly version: string
  readonly hardware: string
  readonly source: 'auto' | 'manual'
}

/** 与 `/api/personal/model-launch-view` 对齐的飞书用户资料摘要。 */
export interface ActorProfile {
  readonly actor: string
  readonly name?: string
  readonly avatarUrl?: string
}

/** `/api/personal/model-launch-view` 完整响应结构。 */
export interface ModelLaunchViewPayload {
  readonly groups: Readonly<Record<string, ModelLaunchMeta>>
  readonly actors: Readonly<Record<string, ActorProfile>>
}

/** 硬件胶囊的配色语义类别。 */
export type HardwareTone = 'tpu' | 'hetero' | 'tk300' | 'amd' | 'gpu'

/** 外层 `(模型 + 版本 + 硬件)` 聚合桶下的单个任务分组条目。 */
export interface ModelLaunchBucketGroup {
  readonly membership: CustomGroupMembership
  readonly meta: ModelLaunchMeta
  readonly updatedAt: number
  readonly actors: readonly string[]
}

/** 「模型上线」视图中的一个最外层卡片（对应一个 `model + version + hardware`）。 */
export interface ModelLaunchBucket {
  readonly key: string
  readonly model: string
  readonly version: string
  readonly hardware: string
  readonly tone: HardwareTone
  readonly updatedAt: number
  readonly actors: readonly string[]
  readonly groups: readonly ModelLaunchBucketGroup[]
}

/**
 * 按归一化硬件标签分配柔和区分色系。
 * @param hardware - 归一化硬件标识（如 `TPU7X`、`TK300+H20`、`TK300`、`H30B`）。
 * @returns 样式色系名。
 */
export function hardwareTone(hardware: string): HardwareTone {
  const upper = hardware.toUpperCase()
  if (upper.includes('+')) return 'hetero'
  if (upper.includes('TPU')) return 'tpu'
  if (upper.includes('TK300')) return 'tk300'
  if (upper.includes('MI3')) return 'amd'
  return 'gpu'
}

/**
 * 收集单条会话的发起人与所有参与人（去重，发起人排首位）。
 * @param summary - 会话摘要对象。
 * @returns 去重后的邮箱前缀列表。
 */
export function collectSessionActors(summary: SessionSummary | undefined): string[] {
  if (summary === undefined) return []
  const seen = new Set<string>()
  const ordered: string[] = []
  const push = (raw: string | undefined | null): void => {
    if (typeof raw !== 'string') return
    const trimmed = raw.trim()
    if (trimmed === '' || seen.has(trimmed)) return
    seen.add(trimmed)
    ordered.push(trimmed)
  }
  push(summary.projectionValues?.sessionInitiator)
  const participants = summary.projectionValues?.sessionParticipants
  if (Array.isArray(participants)) {
    for (const participant of participants) push(participant)
  }
  return ordered
}

function collectGroupActors(
  group: CustomGroupMembership,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  const push = (raw: string | undefined): void => {
    if (raw === undefined) return
    const trimmed = raw.trim()
    if (trimmed === '' || seen.has(trimmed)) return
    seen.add(trimmed)
    ordered.push(trimmed)
  }
  push(group.creator)
  for (const sessionId of group.sessionIds) {
    for (const actor of collectSessionActors(sessionsById[sessionId])) {
      push(actor)
    }
  }
  return ordered
}

function groupLatestUpdatedAt(
  group: CustomGroupMembership,
  rawMemberIds: readonly string[] | undefined,
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
): number {
  let latest = 0
  for (const sessionId of group.sessionIds) {
    const ts = sessionsById[sessionId]?.updatedAt ?? 0
    if (ts > latest) latest = ts
  }
  // 新建分组尚未发送首条消息时只包含 blank 会话（不在 filtered sessionIds 里），
  // 用原始成员里的会话时间戳兜底排序，确保刚建好的分组立刻排在项目最前面不被折进“展开其余”。
  if (latest === 0 && rawMemberIds !== undefined) {
    for (const sessionId of rawMemberIds) {
      const ts = sessionsById[sessionId]?.updatedAt ?? 0
      if (ts > latest) latest = ts
    }
  }
  return latest
}

/**
 * 收集给定自定义分组列表涉及的全部去重 actor（供前端向 Host 请求飞书头像资料）。
 * @param groups - 当前可见的自定义分组集合。
 * @param sessionsById - 会话摘要映射。
 * @returns 去重后的 actor 列表。
 */
export function collectAllGroupActors(
  groups: readonly CustomGroupMembership[],
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
): string[] {
  const seen = new Set<string>()
  for (const group of groups) {
    for (const actor of collectGroupActors(group, sessionsById)) {
      seen.add(actor)
    }
  }
  return [...seen]
}

/**
 * 对单个外层模型下的任务分组应用「默认最多展示 3 个、运行中或当前选中保底露出」的截断规则。
 * @param groups - 已按最近活跃时间倒排的分组列表。
 * @param options - 是否已手动展开全部、判定某分组是否必须保留的回调及条数上限。
 * @returns 可见分组列表与被隐藏的分组数量。
 */
export function limitBucketGroups(
  groups: readonly ModelLaunchBucketGroup[],
  options: {
    readonly expandedAll: boolean
    readonly isPinnedVisible: (group: ModelLaunchBucketGroup) => boolean
    readonly limit?: number
  },
): {
  readonly visible: readonly ModelLaunchBucketGroup[]
  readonly hiddenCount: number
} {
  const limit = options.limit ?? MODEL_LAUNCH_GROUP_LIMIT
  if (options.expandedAll || groups.length <= limit) {
    return { visible: groups, hiddenCount: 0 }
  }
  const visible: ModelLaunchBucketGroup[] = []
  let hiddenCount = 0
  for (let i = 0; i < groups.length; i++) {
    const item = groups[i]!
    if (i < limit || options.isPinnedVisible(item)) {
      visible.push(item)
    } else {
      hiddenCount += 1
    }
  }
  return { visible, hiddenCount }
}

/**
 * 从当前分组、会话摘要、后端识别元数据与搜索词派生「模型上线」视图外层桶列表。
 * @param params - 分组集合、会话摘要、元数据映射、飞书资料映射与可选搜索关键词。
 * @returns 按最新活跃时间倒排的外层 `(模型 + 版本 + 硬件)` 列表。
 */
export function deriveModelLaunchBuckets({
  groups,
  rawMembersByGroupId,
  sessionsById,
  metadataByGroupId,
  actorProfiles,
  query,
}: {
  readonly groups: readonly CustomGroupMembership[]
  readonly rawMembersByGroupId?: Readonly<Record<string, readonly string[] | undefined>>
  readonly sessionsById: Readonly<Record<string, SessionSummary | undefined>>
  readonly metadataByGroupId: Readonly<Record<string, ModelLaunchMeta | undefined>>
  readonly actorProfiles: Readonly<Record<string, ActorProfile | undefined>>
  readonly query: string
}): readonly ModelLaunchBucket[] {
  const normalizedQuery = query.trim().toLowerCase()
  const buckets = new Map<string, {
    key: string
    model: string
    version: string
    hardware: string
    tone: HardwareTone
    updatedAt: number
    actors: string[]
    actorSet: Set<string>
    groups: ModelLaunchBucketGroup[]
  }>()

  for (const group of groups) {
    const meta = metadataByGroupId[group.id]
    if (meta === undefined) continue
    const groupActors = collectGroupActors(group, sessionsById)
    const updatedAt = groupLatestUpdatedAt(group, rawMembersByGroupId?.[group.id], sessionsById)

    if (normalizedQuery !== '') {
      const hayParts = [
        meta.model,
        meta.version,
        meta.hardware,
        group.name,
        ...groupActors,
        ...groupActors.map(a => actorProfiles[a]?.name ?? ''),
        ...group.sessionIds.map(id => sessionsById[id]?.title ?? ''),
      ]
      if (!hayParts.join(' ').toLowerCase().includes(normalizedQuery)) {
        continue
      }
    }

    const key = `${meta.model}||${meta.version}||${meta.hardware}`
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = {
        key,
        model: meta.model,
        version: meta.version,
        hardware: meta.hardware,
        tone: hardwareTone(meta.hardware),
        updatedAt,
        actors: [],
        actorSet: new Set<string>(),
        groups: [],
      }
      buckets.set(key, bucket)
    }
    if (updatedAt > bucket.updatedAt) bucket.updatedAt = updatedAt
    for (const actor of groupActors) {
      if (!bucket.actorSet.has(actor)) {
        bucket.actorSet.add(actor)
        bucket.actors.push(actor)
      }
    }
    bucket.groups.push({ membership: group, meta, updatedAt, actors: groupActors })
  }

  const ordered = [...buckets.values()].map((bucket): ModelLaunchBucket => ({
    key: bucket.key,
    model: bucket.model,
    version: bucket.version,
    hardware: bucket.hardware,
    tone: bucket.tone,
    updatedAt: bucket.updatedAt,
    actors: bucket.actors,
    groups: [...bucket.groups].sort((a, b) => b.updatedAt - a.updatedAt),
  }))

  ordered.sort((a, b) => b.updatedAt - a.updatedAt)
  return ordered
}
