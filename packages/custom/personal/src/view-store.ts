/**
 * 侧边栏分组/排序视图快照存储。
 * 复用 `workspace_view` domain 名称与 schema，无缝兼容旧版本已落盘在 `$DSH_HOME/storages` 下的备份。
 */
import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, type Domain } from '@deepseek-ai/dsh-storage-domain'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { PersonalWorkspaceViewDocument, PersonalWorkspaceViewSnapshot } from './shared.ts'

/** 保留的最新变化快照条数上限。 */
export const MAX_VIEW_SNAPSHOTS = 20

const customGroup = z.object({
  id: z.string().min(1),
  name: z.string(),
  creator: z.string().min(1).max(64).optional(),
}).strict()

const viewDocumentSchema = z.object({
  groupBy: z.enum(['workspace', 'workspace-tree', 'flat', 'custom']),
  orderBy: z.enum(['manual', 'updated']),
  groupExpansion: z.record(z.string(), z.boolean()),
  sessionOrderByAccount: z.record(z.string(), z.array(z.string())),
  customGroups: z.array(customGroup),
  customMembers: z.record(z.string(), z.array(z.string())),
  customGroupSeq: z.number().int().min(0),
  archivedFilter: z.enum(['default', 'show', 'only']).optional(),
}).strict()

const viewSnapshotSchema = z.object({
  takenAt: z.string(),
  document: viewDocumentSchema,
}).strict()

const viewArchiveSchema = z.object({ snapshots: z.array(viewSnapshotSchema) }).strict()

/** 与旧 workspace-controller 中完全一致的存储域定义。 */
export const workspaceViewDomain = defineDomain({
  name: 'workspace_view',
  version: 1,
  global: { schema: viewArchiveSchema, initial: { snapshots: [] } },
  tables: {},
})

/** 仅在内容与最新一份不同时落盘，避免定时推送造成冗余写。 */
export class WorkspaceViewStore {
  private pending: Promise<Domain<typeof workspaceViewDomain>> | undefined

  constructor(private readonly ctx: Context) {
    this.ctx.effect(() => () => {
      const pending = this.pending
      if (pending === undefined) return
      return pending.then(domain => domain.close())
    }, 'personal.viewStoreClose')
    void this.domain().catch((error: unknown) => {
      this.ctx.logger.error(`personal workspace view storage unavailable: ${String(error)}`)
    })
  }

  /**
   * 校验并写入一份新的侧边栏视图快照。
   * @param raw - 浏览器提交的完整视图文档。
   * @returns 实际落盘的快照；若与最新快照相同则返回 undefined。
   */
  async record(raw: unknown): Promise<PersonalWorkspaceViewSnapshot | undefined> {
    const domain = await this.domain()
    const parsed = viewDocumentSchema.parse(raw) as PersonalWorkspaceViewDocument
    const stored = domain.global.get().snapshots
    const newest = stored.at(-1)
    if (newest !== undefined && deepEqualJson(newest.document, parsed)) return undefined
    const snapshot: PersonalWorkspaceViewSnapshot = { takenAt: new Date().toISOString(), document: parsed }
    await domain.global.set({ snapshots: [...stored, snapshot as z.infer<typeof viewSnapshotSchema>].slice(-MAX_VIEW_SNAPSHOTS) })
    return snapshot
  }

  private domain(): Promise<Domain<typeof workspaceViewDomain>> {
    return this.pending ??= this.ctx.storageDomain.open(workspaceViewDomain)
  }
}
