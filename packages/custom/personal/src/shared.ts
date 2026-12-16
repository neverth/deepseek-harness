/**
 * 个人外挂插件的共享路由常量与侧边栏视图备份类型。
 * @module @deepseek-ai/dsh-personal/shared
 */

/** 手动重生成会话标题的 Host 内部路由。 */
export const PERSONAL_REFRESH_TITLE_PATH = '/api/personal/refresh-title'

/** 保存侧边栏分组/排序视图快照的 Host 内部路由。 */
export const PERSONAL_VIEW_SNAPSHOT_PATH = '/api/personal/view-snapshot'

/** 一条手工分组记录。 */
export interface PersonalCustomGroup {
  readonly id: string
  readonly name: string
}

/** 浏览器侧边栏视图完整持久化文档（与旧 workspace_view 存档格式完全兼容）。 */
export interface PersonalWorkspaceViewDocument {
  readonly groupBy: 'workspace' | 'workspace-tree' | 'flat' | 'custom'
  readonly orderBy: 'manual' | 'updated'
  readonly groupExpansion: Record<string, boolean>
  readonly sessionOrderByAccount: Record<string, string[]>
  readonly customGroups: PersonalCustomGroup[]
  readonly customMembers: Record<string, string[]>
  readonly customGroupSeq: number
  readonly archivedFilter?: 'default' | 'show' | 'only'
}

/** 一条落盘的侧边栏视图快照。 */
export interface PersonalWorkspaceViewSnapshot {
  readonly takenAt: string
  readonly document: PersonalWorkspaceViewDocument
}
