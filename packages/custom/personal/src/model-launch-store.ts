/**
 * 「模型上线」侧边栏视图元数据服务。
 *
 * - 持久化人工覆盖（`manual`）与隐藏标记到独立存储域 `personal_model_launch`，零侵入上游 `agent_groups` schema；
 * - 未设置人工覆盖的分组按 `.tmp/<dirName>` 的 `mtime` 增量懒扫描 `run.json + 同 service_id 实验组 facts.json`；
 * - 识别不到具体模型的分组不返回，自动留在「会话」视图不污染「模型上线」视图。
 */
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-groups'
import type { AgentGroupRecord } from '@deepseek-ai/dsh-agent-groups'
import { defineDomain, type Domain } from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Workspace } from '@deepseek-ai/dsh-workspace'
import {
  normalizeHardwareList,
  normalizeModelName,
  probeGroupDirMtime,
  scanGroupDirForModelLaunch,
} from './model-launch-scanner.ts'
import type { PersonalModelLaunchMeta } from './shared.ts'

const TEMP_ROOT = '.tmp'
const SCAN_CONCURRENCY = 8
/** 全量元数据快照的 SWR 刷新间隔（ms）：命中时 0ms 直接返回内存快照，过期后后台静默刷新。 */
const SNAPSHOT_TTL_MS = 15_000

const manualSetSchema = z.object({
  kind: z.literal('set'),
  model: z.string().min(1).max(128),
  version: z.string().min(1).max(64),
  hardware: z.string().min(1).max(64),
}).strict()

const manualHideSchema = z.object({
  kind: z.literal('hide'),
}).strict()

const overrideEntrySchema = z.discriminatedUnion('kind', [manualSetSchema, manualHideSchema])

const modelLaunchStateSchema = z.object({
  overrides: z.record(z.string(), overrideEntrySchema),
}).strict()

type OverrideEntry = z.infer<typeof overrideEntrySchema>
type ModelLaunchState = z.infer<typeof modelLaunchStateSchema>

const INITIAL_STATE: ModelLaunchState = { overrides: {} }

/** 独立存储域：仅存人工覆盖与显式隐藏项，自动识别结果走内存按 mtime 懒缓存。 */
export const personalModelLaunchDomain = defineDomain({
  name: 'personal_model_launch',
  version: 1,
  global: { schema: modelLaunchStateSchema, initial: INITIAL_STATE },
  tables: {},
})

interface AutoCacheEntry {
  readonly dirPath: string
  readonly mtimeMs: number
  readonly meta: PersonalModelLaunchMeta | null
}

async function dirExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    // 路径不存在或不可访问视为未命中。
    return false
  }
}

async function resolveGroupTempDir(
  group: AgentGroupRecord,
  workspaces: readonly Workspace[],
): Promise<string | undefined> {
  const dirName = group.dirName
  if (dirName === undefined) return undefined

  // 1. 优先在持有该分组任一会话的工作区里查找 `.tmp/<dirName>`
  const sessionSet = new Set<string>(group.sessionIds)
  const prioritized: Workspace[] = []
  const fallback: Workspace[] = []
  for (const workspace of workspaces) {
    if (workspace.sessionIds.some(id => sessionSet.has(id))) {
      prioritized.push(workspace)
    } else {
      fallback.push(workspace)
    }
  }
  for (const workspace of [...prioritized, ...fallback]) {
    const candidate = join(workspace.path, TEMP_ROOT, dirName)
    if (await dirExists(candidate)) return candidate
  }
  return undefined
}

/** 负责聚合全部自定义分组的「模型上线」元数据并处理人工覆盖。 */
export class ModelLaunchViewStore {
  private pending: Promise<Domain<typeof personalModelLaunchDomain>> | undefined
  private readonly autoCache = new Map<string, AutoCacheEntry>()
  private snapshot: Record<string, PersonalModelLaunchMeta> | undefined
  private snapshotAt = 0
  private refreshInFlight: Promise<Record<string, PersonalModelLaunchMeta>> | undefined

  constructor(private readonly ctx: Context) {
    this.ctx.effect(() => () => {
      const pending = this.pending
      if (pending === undefined) return
      return pending.then(domain => domain.close())
    }, 'personal.modelLaunchStoreClose')
    // 启动时后台预热一次快照，确保用户首次打开视图直接命中内存缓存。
    void this.refreshSnapshot().catch(() => {
      // 启动早期工作区尚未就绪时静默忽略，首次请求时会再刷新。
    })
  }

  /**
   * 汇总所有识别到模型的分组元数据（`manual` 覆盖优先，其余按 `.tmp/<dirName>` 增量自动识别）。
   * 采用 SWR 策略：已有快照时立即返回（<1ms），过期或有新分组时在后台单飞刷新，绝不阻塞页面切换。
   * @returns 以 `groupId` 为键的元数据映射；识别不到或显式隐藏的分组不包含在内。
   */
  async listGroupMetadata(): Promise<Record<string, PersonalModelLaunchMeta>> {
    if (this.snapshot !== undefined) {
      if (Date.now() - this.snapshotAt > SNAPSHOT_TTL_MS) {
        void this.refreshSnapshot()
      }
      return this.snapshot
    }
    return this.refreshSnapshot()
  }

  private refreshSnapshot(): Promise<Record<string, PersonalModelLaunchMeta>> {
    if (this.refreshInFlight !== undefined) return this.refreshInFlight
    const task = this.computeGroupMetadata().then((computed) => {
      this.snapshot = computed
      this.snapshotAt = Date.now()
      return computed
    }).finally(() => {
      this.refreshInFlight = undefined
    })
    this.refreshInFlight = task
    return task
  }

  private async computeGroupMetadata(): Promise<Record<string, PersonalModelLaunchMeta>> {
    const domain = await this.domain()
    const overrides = domain.global.get().overrides
    const groups = this.ctx.agentGroups.list()
    const workspaces = this.ctx.workspaceRegistry.list()
    const result: Record<string, PersonalModelLaunchMeta> = {}

    // 先把所有已落盘的人工覆盖直接放进结果，避免浏览器刚建组、saveGroups 异步推送尚未抵达 Host 时
    // 紧随其后的 GET 请求漏掉新分组，造成前端乐观状态被冲掉。
    for (const [groupId, override] of Object.entries(overrides)) {
      if (override.kind === 'set') {
        result[groupId] = {
          model: override.model,
          version: override.version,
          hardware: override.hardware,
          source: 'manual',
        }
      }
    }

    const toScan: AgentGroupRecord[] = []
    for (const group of groups) {
      const override = overrides[group.id]
      if (override !== undefined) continue
      if (group.dirName !== undefined) {
        toScan.push(group)
      }
    }

    // 有界并发增量扫描 `.tmp/<dirName>`，缓存命中时仅核对 mtime，不重解析 JSON。
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < toScan.length) {
        const group = toScan[cursor++]
        if (group === undefined) return
        const dirPath = await resolveGroupTempDir(group, workspaces)
        if (dirPath === undefined) continue
        const cached = this.autoCache.get(group.id)
        if (cached !== undefined && cached.dirPath === dirPath) {
          const latestMtime = await probeGroupDirMtime(dirPath)
          if (latestMtime === cached.mtimeMs) {
            if (cached.meta !== null) result[group.id] = cached.meta
            continue
          }
        }
        const scanned = await scanGroupDirForModelLaunch(dirPath)
        this.autoCache.set(group.id, { dirPath, mtimeMs: scanned.mtimeMs, meta: scanned.meta })
        if (scanned.meta !== null) {
          result[group.id] = scanned.meta
        }
      }
    }

    const workerCount = Math.min(SCAN_CONCURRENCY, toScan.length)
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return result
  }

  /**
   * 为指定分组设置人工覆盖的模型/版本/硬件归属（`manual` 永远优先于自动扫描）。
   * @param groupId - 分组 ID。
   * @param input - 手工指定的模型、版本与硬件。
   */
  async setManualOverride(
    groupId: string,
    input: { readonly model: string; readonly version: string; readonly hardware: string },
  ): Promise<void> {
    const version = input.version.trim() || 'default'
    const model = normalizeModelName(input.model, version)
    const hardware = normalizeHardwareList([input.hardware]) || input.hardware.trim()
    if (model === '' || hardware === '') {
      throw new Error('model and hardware must be non-empty')
    }
    const entry: OverrideEntry = manualSetSchema.parse({
      kind: 'set',
      model,
      version,
      hardware,
    })
    const domain = await this.domain()
    const current = domain.global.get().overrides
    await domain.global.set({ overrides: { ...current, [groupId]: entry } })
    if (this.snapshot !== undefined) {
      this.snapshot = {
        ...this.snapshot,
        [groupId]: { model, version, hardware, source: 'manual' },
      }
    }
  }

  /**
   * 显式将某个分组从「模型上线」视图中隐藏（仍在「会话」视图保留）。
   * @param groupId - 分组 ID。
   */
  async hideGroup(groupId: string): Promise<void> {
    const domain = await this.domain()
    const current = domain.global.get().overrides
    await domain.global.set({ overrides: { ...current, [groupId]: { kind: 'hide' } } })
    if (this.snapshot !== undefined) {
      const next: Record<string, PersonalModelLaunchMeta> = {}
      for (const [k, v] of Object.entries(this.snapshot)) {
        if (k !== groupId) next[k] = v
      }
      this.snapshot = next
    }
  }

  /**
   * 清除指定分组的人工覆盖或隐藏状态，恢复由 `.tmp/<dirName>` 自动识别。
   * @param groupId - 分组 ID。
   */
  async clearOverride(groupId: string): Promise<void> {
    const domain = await this.domain()
    const current: Record<string, OverrideEntry> = {}
    for (const [k, v] of Object.entries(domain.global.get().overrides)) {
      if (k !== groupId) current[k] = v
    }
    this.autoCache.delete(groupId)
    await domain.global.set({ overrides: current })
    this.snapshot = undefined
    this.snapshotAt = 0
  }

  private domain(): Promise<Domain<typeof personalModelLaunchDomain>> {
    return this.pending ??= this.ctx.storageDomain.open(personalModelLaunchDomain)
  }
}
