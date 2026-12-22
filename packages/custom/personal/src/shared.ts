/**
 * 个人外挂插件的共享路由常量、项目协同极简类型与侧边栏视图备份类型。
 * @module @deepseek-ai/dsh-personal/shared
 */

/** 手动重生成会话标题的 Host 内部路由。 */
export const PERSONAL_REFRESH_TITLE_PATH = '/api/personal/refresh-title'

/** 保存侧边栏分组/排序视图快照的 Host 内部路由。 */
export const PERSONAL_VIEW_SNAPSHOT_PATH = '/api/personal/view-snapshot'

/** 查询/手工覆盖模型上线侧边栏视图元数据的 Host 内部路由。 */
export const PERSONAL_MODEL_LAUNCH_VIEW_PATH = '/api/personal/model-launch-view'

/** 同源代理/缓存飞书用户头像 PNG 的 Host 前缀路由（后接 `/<actor>`）。 */
export const PERSONAL_ACTOR_AVATAR_PATH = '/api/personal/actor-avatar'

/** 项目协同控制面（地图/原话流/派活/动态路由/巡检/提醒）Host 前缀路由。 */
export const PERSONAL_PROJECT_BASE_PATH = '/api/personal/project'

/** 归一化后的模型上线项目三元组标识。 */
export interface ProjectIdentity {
  readonly model: string
  readonly version: string
  readonly hardware: string
}

/** 飞书会话与 DSH 分组的唯一 1 对 1 持久化映射（不再冗余保存项目归属）。 */
export interface ChatGroupLink {
  readonly chatId: string
  readonly groupId: string
  readonly chatType: 'group' | 'p2p'
  readonly chatLabel?: string | undefined
  readonly larkAppId?: string | undefined
  readonly botmuxSessionId?: string | undefined
  readonly updatedAt: number
}

/** 精确到点提醒项（感知 3 唯一持久化提醒源，一次性触发不重炸）。 */
export interface ProjectReminderRecord {
  readonly id: string
  readonly groupId: string
  readonly chatId?: string | undefined
  readonly title: string
  readonly note?: string | undefined
  readonly owner?: string | undefined
  readonly dueAt: number
  readonly status: 'open' | 'done'
  readonly notifiedAt?: number | undefined
  readonly createdAt: number
}

/** 单个自定义分组在「模型上线」视图下的归属元数据。 */
export interface PersonalModelLaunchMeta {
  /** 归一化后的模型名称（如 `deepseek-v4-1-flash`、`doubao-seed-2-5-turbo`）。 */
  readonly model: string
  /** 模型版本号（如 `261214`、`preview`）。 */
  readonly version: string
  /** 归一化后的硬件形态（如 `TPU7X`、`TK300+H20`、`TK300`、`H30B`）。 */
  readonly hardware: string
  /** 来源：自动从 `.tmp/<dirName>` 识别，或由人工覆盖指定。 */
  readonly source: 'auto' | 'manual'
}

/** 飞书用户资料缓存摘要（供侧边栏展示中文名与头像）。 */
export interface PersonalActorProfile {
  readonly actor: string
  readonly name?: string
  readonly avatarUrl?: string
}

/** `GET /api/personal/model-launch-view` 响应载荷。 */
export interface PersonalModelLaunchViewResponse {
  readonly groups: Record<string, PersonalModelLaunchMeta>
  readonly actors: Record<string, PersonalActorProfile>
}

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
