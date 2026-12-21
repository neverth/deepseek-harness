/**
 * 「模型上线」侧边栏三层视图组件：
 * - L1 最外层（14px/600）：按 `(模型 + 版本 + 硬件)` 聚合成卡片，右侧展示维护人飞书叠放圆头像；
 * - L2 中层（13px/500）：保留原有任务分组名称与 16px 发起人头像，默认最多露 3 个（运行中/当前选中除外）；
 * - L3 内层（12px/400）：单行简洁会话（不展示用户 input 预览），右侧展示发起人 + 参与人的 14px 飞书圆头像，
 *   默认最多露 3 条（运行中/当前选中除外）；
 * - 识别不到具体模型的分组自动不展示；不做归档、不做状态筛选，纯按活跃时间倒排。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import {
  Button, HoverCardGroup, IconEditOutlineRegular, IconFolderCloseRegular, IconFolderOpenRegular,
  IconNewChatOutlineRegular, IconProjectAddOutlineRegular, IconTriangleRightFillRegular, Modal,
  relativeTime, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import {
  currentRowSessionId, type CustomGroupMembership, deriveCustomGroups, type GroupNode,
  type SessionNode, type SessionOrderBy, type SessionRowState,
} from '../tree.ts'
import {
  type ActorProfile, collectAllGroupActors, collectSessionActors, deriveModelLaunchBuckets,
  type HardwareTone, limitBucketGroups, type ModelLaunchBucket, type ModelLaunchBucketGroup,
  type ModelLaunchMeta, type ModelLaunchViewPayload,
} from './model-launch-buckets.ts'
import { ActorAvatar, AvatarStack, mergeActorProfiles } from './ActorAvatars.tsx'
import { requiredWatermark, SESSION_WATERMARK_BASE, watermarkRows } from './watermark.ts'
import css from './ModelLaunchGroupTree.module.css'

/** 文档相对路径，兼容主域直连与子路径反代（如 MLT / aml-qa-tools）。 */
const MODEL_LAUNCH_VIEW_ENDPOINT = 'api/personal/model-launch-view'
/** 默认自动展开最近活跃的外层模型卡片数量。 */
const DEFAULT_EXPANDED_BUCKETS = 4
/** 后台预取飞书头像后的静默回刷延时（最多回刷 2 次）。 */
const AVATAR_RETRY_DELAYS_MS = [2_000, 4_500] as const
/** 模块级缓存：切回「全量会话」再切回「模型上线测试」时 0ms 秒开，后台静默刷新。 */
let cachedModelLaunchPayload: ModelLaunchViewPayload | undefined

const TONE_CLASS: Readonly<Record<HardwareTone, string | undefined>> = {
  tpu: css.toneTpu,
  hetero: css.toneHetero,
  tk300: css.toneTk300,
  amd: css.toneAmd,
  gpu: css.toneGpu,
}

type Translate = WorkspaceBrowserProps['t']

/** `ModelLaunchGroupTree` 组件入参。 */
export type ModelLaunchGroupTreeProps = Pick<
  WorkspaceBrowserProps,
  | 'useSessionStatus'
  | 'useSessionAccess'
  | 'useWorkspaceAccess'
  | 'useRemoteAccess'
  | 'open'
  | 't'
  | 'usePanelInfo'
  | 'renderFactorySlot'
  | 'useContextMenuOpener'
  | 'useContextMenu'
> & PropsRenderSlots<
  | 'sidebar.workspaces.session.menu.item'
  | 'sidebar.workspaces.session.row.action'
  | 'sidebar.session.row.trailing'
  | 'sidebar.session.row.leading'
  | 'sidebar.session.row.hover'
> & {
  readonly list: SessionListState
  readonly groups: readonly CustomGroupMembership[]
  readonly rawMembersByGroupId?: Readonly<Record<string, readonly string[] | undefined>>
  readonly focusedGroupId?: string | undefined
  readonly orderBy: SessionOrderBy
  readonly rowState: SessionRowState
  readonly query: string
  readonly existingGroupNames?: readonly string[]
  readonly onRenameGroup: (groupId: string, nextName: string) => void
  readonly onCreateInGroup?: (groupId: string) => void
  /** 在指定项目下新建自定义分组并返回新分配的 groupId。 */
  readonly onCreateGroupInProject?: (name: string) => string | undefined
  readonly onSessionRenameRequest: (sessionId: SessionId, currentTitle: string) => void
  readonly onAcknowledge: (sessionId: SessionId) => void
  readonly revealSessionId?: SessionId | undefined
  readonly onSessionRevealed: (sessionId: SessionId) => void
}

function formatCompactTime(updatedAt: number, now: number, t: Translate): string {
  if (updatedAt <= 0) return ''
  const { unit, n } = relativeTime(updatedAt, now)
  return unit === 'now' ? t('time.now') : t(`time.${unit}`, { n })
}

function sessionDisplayTitle(node: SessionNode, t: Translate): string {
  return node.blank ? t('session.new') : (node.title || t('session.untitled'))
}

function formatDefaultGroupStamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(now.getFullYear() % 100)}-${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
}

function CompactSessionRow({
  node,
  actors,
  profiles,
  brokenActors,
  onBroken,
  selected,
  now,
  onOpen,
  onRenameRequest,
  renderSlot,
  renderFactorySlot,
  useContextMenuOpener,
  useContextMenu,
  t,
}: {
  readonly node: SessionNode
  readonly actors: readonly string[]
  readonly profiles: Readonly<Record<string, ActorProfile | undefined>>
  readonly brokenActors: ReadonlySet<string>
  readonly onBroken: (actor: string) => void
  readonly selected: boolean
  readonly now: number
  readonly onOpen: (sessionId: SessionId) => void
  readonly onRenameRequest: (sessionId: SessionId, currentTitle: string) => void
  readonly renderSlot: ModelLaunchGroupTreeProps['renderSlot']
  readonly renderFactorySlot: ModelLaunchGroupTreeProps['renderFactorySlot']
  readonly useContextMenuOpener: ModelLaunchGroupTreeProps['useContextMenuOpener']
  readonly useContextMenu: ModelLaunchGroupTreeProps['useContextMenu']
  readonly t: Translate
}) {
  const title = sessionDisplayTitle(node, t)
  const menuOpener = useId()
  useContextMenuOpener(active => active === menuOpener)
  const { getTriggerProps } = useContextMenu()
  const running = node.running || node.runningSubagentCount > 0
  const dotState = running
    ? 'ongoing'
    : node.pendingInteraction !== undefined
      ? 'warning'
      : undefined

  return (
    <div
      className={clsx(css.sessionRow, selected && css.sessionRowSelected)}
      role="treeitem"
      aria-selected={selected}
      tabIndex={0}
      data-model-launch-session={node.id}
      onClick={() => { onOpen(node.id) }}
      {...getTriggerProps(
        node.blank ? undefined : { kind: 'session', value: { sessionId: node.id, displayTitle: node.title } },
        {
          onKeyDown: (event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onOpen(node.id)
            }
          },
        },
      )}
    >
      {dotState !== undefined && (
        <span className={css.sessionStateCell}>
          <StateDot state={dotState} />
        </span>
      )}
      <span
        className={css.sessionTitle}
        title={title}
        onDoubleClick={(e) => {
          if (node.blank) return
          e.stopPropagation()
          onRenameRequest(node.id, node.title)
        }}
      >
        {title}
      </span>
      {!node.blank && (
        <>
          <span className={css.sessionTrailing}>
            <AvatarStack
              actors={actors}
              profiles={profiles}
              brokenActors={brokenActors}
              onBroken={onBroken}
              small
              maxVisible={3}
            />
            <span className={css.sessionTime}>{formatCompactTime(node.updatedAt, now, t)}</span>
          </span>
          <span className={css.sessionRowActions} onClick={(e) => { e.stopPropagation() }}>
            {renderFactorySlot('contextMenu.button', {
              target: { kind: 'session', value: { sessionId: node.id, displayTitle: node.title } },
              label: t('actions.session.aria', { name: title }),
              size: 'row',
              opener: menuOpener,
            })}
            {renderSlot('sidebar.workspaces.session.row.action', { sessionId: node.id, displayTitle: node.title })}
          </span>
        </>
      )}
    </div>
  )
}

/**
 * 渲染「模型上线」三层视图：L1 模型+版本+硬件卡片、L2 任务分组、L3 简洁会话（含参与人飞书头像）。
 * @param props - 侧边栏共享的会话列表、分组与交互回调。
 */
export function ModelLaunchGroupTree({
  list,
  groups,
  rawMembersByGroupId,
  focusedGroupId,
  orderBy,
  rowState,
  query,
  existingGroupNames,
  useSessionStatus,
  useRemoteAccess,
  open,
  onCreateInGroup,
  onCreateGroupInProject,
  onSessionRenameRequest,
  renderSlot,
  renderFactorySlot,
  useContextMenuOpener,
  useContextMenu,
  revealSessionId,
  t,
}: ModelLaunchGroupTreeProps) {
  const [payload, setPayload] = useState<ModelLaunchViewPayload>(
    () => cachedModelLaunchPayload ?? { groups: {}, actors: {} },
  )
  const [loaded, setLoaded] = useState(() => cachedModelLaunchPayload !== undefined)
  const [brokenActors, setBrokenActors] = useState<ReadonlySet<string>>(() => new Set())
  const [bucketToggle, setBucketToggle] = useState<Readonly<Record<string, boolean>>>({})
  const [expandedAllGroupsInBucket, setExpandedAllGroupsInBucket] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedGroups, setExpandedGroups] = useState<Readonly<Record<string, boolean>>>({})
  const [expandedAllSessions, setExpandedAllSessions] = useState<ReadonlySet<string>>(() => new Set())
  const [editTarget, setEditTarget] = useState<{
    readonly groupId: string
    readonly groupName: string
    readonly source: 'auto' | 'manual'
  } | null>(null)
  const [draftModel, setDraftModel] = useState('')
  const [draftVersion, setDraftVersion] = useState('')
  const [draftHardware, setDraftHardware] = useState('')
  const [saving, setSaving] = useState(false)
  const [createTarget, setCreateTarget] = useState<{
    readonly bucketKey: string
    readonly model: string
    readonly version: string
    readonly hardware: string
    readonly tone: HardwareTone
  } | null>(null)
  const [createDraft, setCreateDraft] = useState('')
  const [creatingGroup, setCreatingGroup] = useState(false)
  const createComposingRef = useRef(false)

  const statuses = useSessionStatus(s => s)
  const canCreateSession = useRemoteAccess('session/create')
  const current = Object.values(list.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
    ?? currentRowSessionId(list)
  const [now] = useState(() => Date.now())

  const allActors = useMemo(
    () => collectAllGroupActors(groups, list.byId),
    [groups, list.byId],
  )
  const actorsSignature = useMemo(() => [...allActors].sort().join(','), [allActors])
  const groupSignature = useMemo(
    () => groups.map(g => `${g.id}:${String(g.sessionIds.length)}`).join('|'),
    [groups],
  )
  const retryTimerRef = useRef<number | undefined>(undefined)

  const fetchView = useCallback(async (retryIndex: number): Promise<void> => {
    const querySuffix = actorsSignature !== '' ? `?actors=${encodeURIComponent(actorsSignature)}` : ''
    try {
      const response = await fetch(`${MODEL_LAUNCH_VIEW_ENDPOINT}${querySuffix}`, {
        method: 'GET',
        cache: 'no-store',
      })
      if (!response.ok) return
      const data = await response.json() as Partial<ModelLaunchViewPayload>
      const nextGroups = data.groups ?? {}
      const nextActors = data.actors ?? {}
      const nextPayload = { groups: nextGroups, actors: nextActors }
      cachedModelLaunchPayload = nextPayload
      setPayload(nextPayload)
      mergeActorProfiles(nextActors)
      setLoaded(true)
      const delay = AVATAR_RETRY_DELAYS_MS[retryIndex]
      const actorList = actorsSignature === '' ? [] : actorsSignature.split(',')
      if (delay !== undefined && actorList.some(a => nextActors[a]?.avatarUrl === undefined)) {
        window.clearTimeout(retryTimerRef.current)
        retryTimerRef.current = window.setTimeout(() => {
          void fetchView(retryIndex + 1)
        }, delay)
      }
    } catch {
      // 网络波动或离线时保持已有视图，不抛出未捕获异常。
      setLoaded(true)
    }
  }, [actorsSignature])

  useEffect(() => {
    void fetchView(0)
    return () => { window.clearTimeout(retryTimerRef.current) }
  }, [fetchView, groupSignature])

  const markBrokenActor = useCallback((actor: string): void => {
    setBrokenActors((prev) => {
      if (prev.has(actor)) return prev
      const next = new Set(prev)
      next.add(actor)
      return next
    })
  }, [])

  // 复用 deriveCustomGroups 获取每组根会话及精确运行态（含运行中子 Agent 计数）。
  const sectionsById = useMemo(() => {
    const derived = deriveCustomGroups(list, groups, rowState, statuses, {
      expandedGroups: groups.map(group => group.id),
      ungroupedOrder: [],
      orderBy,
      includeSubagents: false,
    })
    const map = new Map<string, GroupNode>()
    for (const section of derived) {
      map.set(section.key, section)
    }
    return map
  }, [groups, list, orderBy, rowState, statuses])

  const buckets = useMemo(() => deriveModelLaunchBuckets({
    groups,
    ...(rawMembersByGroupId === undefined ? {} : { rawMembersByGroupId }),
    sessionsById: list.byId,
    metadataByGroupId: payload.groups,
    actorProfiles: payload.actors,
    query,
  }), [groups, list.byId, payload.actors, payload.groups, query, rawMembersByGroupId])

  const currentGroupId = useMemo(() => {
    if (current !== undefined) {
      for (const bucket of buckets) {
        for (const item of bucket.groups) {
          if (item.membership.sessionIds.includes(current)) return item.membership.id
          if (rawMembersByGroupId?.[item.membership.id]?.includes(current)) return item.membership.id
        }
      }
    }
    return focusedGroupId
  }, [buckets, current, focusedGroupId, rawMembersByGroupId])

  const currentBucketKey = useMemo(() => {
    if (currentGroupId === undefined) return undefined
    for (const bucket of buckets) {
      if (bucket.groups.some(item => item.membership.id === currentGroupId)) {
        return bucket.key
      }
    }
    return undefined
  }, [buckets, currentGroupId])

  const isGroupPinnedVisible = useCallback((item: ModelLaunchBucketGroup): boolean => {
    const gid = item.membership.id
    if (gid === currentGroupId) return true
    const section = sectionsById.get(gid)
    if (section === undefined) return false
    return section.sessions.some(node =>
      node.running
      || node.runningSubagentCount > 0
      || (revealSessionId !== undefined && node.id === revealSessionId),
    )
  }, [currentGroupId, revealSessionId, sectionsById])

  const isBucketExpanded = (bucket: ModelLaunchBucket, index: number): boolean => {
    if (query.trim() !== '') return true
    const manual = bucketToggle[bucket.key]
    if (manual !== undefined) return manual
    return index < DEFAULT_EXPANDED_BUCKETS || bucket.key === currentBucketKey
  }

  const isGroupExpanded = (groupId: string): boolean => {
    if (query.trim() !== '') return true
    const manual = expandedGroups[groupId]
    if (manual !== undefined) return manual
    return groupId === currentGroupId
  }

  const openEditModal = (groupId: string, groupName: string, meta: ModelLaunchMeta): void => {
    setEditTarget({ groupId, groupName, source: meta.source })
    setDraftModel(meta.model)
    setDraftVersion(meta.version)
    setDraftHardware(meta.hardware)
  }

  const openCreateGroupModal = (bucket: ModelLaunchBucket): void => {
    const defaultName = t('group.launchName', { stamp: formatDefaultGroupStamp(new Date()) })
    setCreateTarget({
      bucketKey: bucket.key,
      model: bucket.model,
      version: bucket.version,
      hardware: bucket.hardware,
      tone: bucket.tone,
    })
    setCreateDraft(defaultName)
  }

  const createTrimmed = createDraft.trim()
  const allKnownNames = existingGroupNames ?? groups.map(g => g.name)
  const createDuplicate = createTarget !== null && createTrimmed !== ''
    && allKnownNames.includes(createTrimmed)
  const createBlocked = createTarget === null || creatingGroup || createTrimmed === '' || createDuplicate

  const confirmCreateGroup = async (): Promise<void> => {
    if (createBlocked || createTarget === null || onCreateGroupInProject === undefined) return
    setCreatingGroup(true)
    try {
      const newGroupId = onCreateGroupInProject(createTrimmed)
      if (newGroupId === undefined) return
      const manualMeta: ModelLaunchMeta = {
        model: createTarget.model,
        version: createTarget.version,
        hardware: createTarget.hardware,
        source: 'manual',
      }
      // 先乐观挂入当前项目，再持久化人工归属，确保新分组 0 秒出现在项目下。
      setPayload(prev => ({
        ...prev,
        groups: { ...prev.groups, [newGroupId]: manualMeta },
      }))
      setBucketToggle(prev => ({ ...prev, [createTarget.bucketKey]: true }))
      setExpandedGroups(prev => ({ ...prev, [newGroupId]: true }))
      const querySuffix = actorsSignature !== '' ? `?actors=${encodeURIComponent(actorsSignature)}` : ''
      try {
        const response = await fetch(`${MODEL_LAUNCH_VIEW_ENDPOINT}${querySuffix}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            groupId: newGroupId,
            action: 'set',
            model: createTarget.model,
            version: createTarget.version,
            hardware: createTarget.hardware,
          }),
        })
        if (response.ok) {
          const data = await response.json() as Partial<ModelLaunchViewPayload>
          setPayload(prev => ({
            groups: { ...(data.groups ?? prev.groups), [newGroupId]: manualMeta },
            actors: data.actors ?? prev.actors,
          }))
          if (data.actors !== undefined) mergeActorProfiles(data.actors)
        }
      } catch {
        // 网络短暂异常时保留乐观状态，不阻塞进入新会话。
      }
      setCreateTarget(null)
      onCreateInGroup?.(newGroupId)
    } finally {
      setCreatingGroup(false)
    }
  }

  const submitOverride = async (action: 'set' | 'reset' | 'hide'): Promise<void> => {
    if (editTarget === null || saving) return
    setSaving(true)
    try {
      const querySuffix = actorsSignature !== '' ? `?actors=${encodeURIComponent(actorsSignature)}` : ''
      const response = await fetch(`${MODEL_LAUNCH_VIEW_ENDPOINT}${querySuffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(action === 'set'
          ? {
            groupId: editTarget.groupId,
            action: 'set',
            model: draftModel.trim(),
            version: draftVersion.trim(),
            hardware: draftHardware.trim(),
          }
          : { groupId: editTarget.groupId, action }),
      })
      if (response.ok) {
        const data = await response.json() as Partial<ModelLaunchViewPayload>
        setPayload({ groups: data.groups ?? {}, actors: data.actors ?? {} })
        setEditTarget(null)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <HoverCardGroup className={css.root} data-model-launch-tree="">
        {buckets.length === 0 && (
          <div className={css.empty}>
            {!loaded
              ? t('modelLaunchView.loading')
              : query.trim() !== ''
                ? t('empty.noMatches')
                : t('modelLaunchView.empty')}
          </div>
        )}
        {buckets.map((bucket, index) => {
          const bucketExpanded = isBucketExpanded(bucket, index)
          const allGroupsExpanded = query.trim() !== '' || expandedAllGroupsInBucket.has(bucket.key)
          const groupSlice = limitBucketGroups(bucket.groups, {
            expandedAll: allGroupsExpanded,
            isPinnedVisible: isGroupPinnedVisible,
          })
          const collapsedGroupOverflow = limitBucketGroups(bucket.groups, {
            expandedAll: false,
            isPinnedVisible: isGroupPinnedVisible,
          }).hiddenCount

          return (
            <section key={bucket.key} className={css.bucket} data-model-launch-bucket={bucket.key}>
              <div
                role="button"
                tabIndex={0}
                className={css.bucketHeader}
                aria-expanded={bucketExpanded}
                onClick={() => {
                  setBucketToggle(prev => ({ ...prev, [bucket.key]: !bucketExpanded }))
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setBucketToggle(prev => ({ ...prev, [bucket.key]: !bucketExpanded }))
                  }
                }}
              >
                <span className={clsx(css.chevron, bucketExpanded && css.chevronExpanded)}>
                  <IconTriangleRightFillRegular size={9} />
                </span>
                <div className={css.bucketMeta}>
                  <div className={css.bucketTitleRow}>
                    <span className={css.bucketModel} title={bucket.model}>{bucket.model}</span>
                    {bucket.updatedAt > 0 && (
                      <span className={css.bucketTime}>{formatCompactTime(bucket.updatedAt, now, t)}</span>
                    )}
                    {canCreateSession && onCreateGroupInProject !== undefined && (
                      <Tooltip label={t('modelLaunchView.newGroup.tooltip', { model: bucket.model })} side="top" portal>
                        <button
                          type="button"
                          className={clsx(css.rowIconBtn, css.bucketAddBtn)}
                          aria-label={t('modelLaunchView.newGroup.tooltip', { model: bucket.model })}
                          data-project-add-group={bucket.key}
                          onClick={(e) => {
                            e.stopPropagation()
                            openCreateGroupModal(bucket)
                          }}
                        >
                          <IconProjectAddOutlineRegular size={13} />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                  <div className={css.bucketSubRow}>
                    <span className={css.versionChip} title={bucket.version}>{bucket.version}</span>
                    <span className={clsx(css.hardwareChip, TONE_CLASS[bucket.tone])} title={bucket.hardware}>
                      {bucket.hardware}
                    </span>
                    <AvatarStack
                      actors={bucket.actors}
                      profiles={payload.actors}
                      brokenActors={brokenActors}
                      onBroken={markBrokenActor}
                    />
                  </div>
                </div>
              </div>

              {bucketExpanded && (
                <div className={css.bucketBody}>
                  {groupSlice.visible.map((item) => {
                    const groupId = item.membership.id
                    const groupExpanded = isGroupExpanded(groupId)
                    const section = sectionsById.get(groupId)
                    const primaryActor = item.membership.creator ?? item.actors[0]
                    const rows = section?.sessions ?? []
                    const showAllSessions = query.trim() !== '' || expandedAllSessions.has(groupId)
                    // 严格复用老逻辑：默认 3 条，但运行中或当前选中的会话自动抬高水位线绝不隐藏
                    const minWatermark = Math.max(
                      SESSION_WATERMARK_BASE,
                      requiredWatermark(rows, current, revealSessionId, true),
                    )
                    const collapsedSessions = watermarkRows(rows, minWatermark, true)
                    const visibleSessions = watermarkRows(
                      rows,
                      showAllSessions ? Infinity : minWatermark,
                      true,
                    )

                    return (
                      <div key={groupId} className={css.groupItem} data-model-launch-group={groupId}>
                        <div
                          className={clsx(css.groupRow, groupId === currentGroupId && css.groupRowSelected)}
                          role="button"
                          tabIndex={0}
                          aria-expanded={groupExpanded}
                          onClick={() => {
                            setExpandedGroups(prev => ({ ...prev, [groupId]: !groupExpanded }))
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setExpandedGroups(prev => ({ ...prev, [groupId]: !groupExpanded }))
                            }
                          }}
                        >
                          <span className={clsx(css.chevron, groupExpanded && css.chevronExpanded)}>
                            <IconTriangleRightFillRegular size={8} />
                          </span>
                          <span className={css.folderIcon}>
                            {groupExpanded
                              ? <IconFolderOpenRegular size={13} />
                              : <IconFolderCloseRegular size={13} />}
                          </span>
                          <span className={css.groupName} title={item.membership.name}>
                            {item.membership.name}
                          </span>
                          <div className={css.groupTrailing}>
                            {(primaryActor !== undefined || item.updatedAt > 0) && (
                              <span className={css.groupAvatarSlot}>
                                {primaryActor !== undefined && (
                                  <ActorAvatar
                                    actor={primaryActor}
                                    profile={payload.actors[primaryActor]}
                                    size="single"
                                    broken={brokenActors.has(primaryActor)}
                                    onBroken={markBrokenActor}
                                  />
                                )}
                                {item.updatedAt > 0 && (
                                  <span className={css.groupTime}>
                                    {formatCompactTime(item.updatedAt, now, t)}
                                  </span>
                                )}
                              </span>
                            )}
                            <span className={css.groupHoverActions}>
                              {canCreateSession && onCreateInGroup !== undefined && (
                                <Tooltip label={t('group.newSession.tooltip', { name: item.membership.name })} side="top" portal>
                                  <button
                                    type="button"
                                    className={css.rowIconBtn}
                                    aria-label={t('group.newSession.tooltip', { name: item.membership.name })}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onCreateInGroup(groupId)
                                    }}
                                  >
                                    <IconNewChatOutlineRegular size={13} />
                                  </button>
                                </Tooltip>
                              )}
                              <Tooltip label={t('modelLaunchView.editMeta')} side="top" portal>
                                <button
                                  type="button"
                                  className={css.rowIconBtn}
                                  aria-label={t('modelLaunchView.editMeta')}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    openEditModal(groupId, item.membership.name, item.meta)
                                  }}
                                >
                                  <IconEditOutlineRegular size={12} />
                                </button>
                              </Tooltip>
                            </span>
                          </div>
                        </div>

                        {groupExpanded && visibleSessions.rows.length > 0 && (
                          <div className={css.sessionList} role="group">
                            {visibleSessions.rows.map((node) => {
                              const sessionActors = collectSessionActors(list.byId[node.id])
                              return (
                                <CompactSessionRow
                                  key={node.id}
                                  node={node}
                                  actors={sessionActors}
                                  profiles={payload.actors}
                                  brokenActors={brokenActors}
                                  onBroken={markBrokenActor}
                                  selected={node.id === current}
                                  now={now}
                                  onOpen={open}
                                  onRenameRequest={onSessionRenameRequest}
                                  renderSlot={renderSlot}
                                  renderFactorySlot={renderFactorySlot}
                                  useContextMenuOpener={useContextMenuOpener}
                                  useContextMenu={useContextMenu}
                                  t={t}
                                />
                              )
                            })}
                            {collapsedSessions.hiddenCount > 0 && query.trim() === '' && (
                              <button
                                type="button"
                                className={css.overflowBtn}
                                data-session-overflow={groupId}
                                onClick={() => {
                                  setExpandedAllSessions((prev) => {
                                    const next = new Set(prev)
                                    if (showAllSessions) next.delete(groupId)
                                    else next.add(groupId)
                                    return next
                                  })
                                }}
                              >
                                {showAllSessions
                                  ? t('sessions.collapse')
                                  : t('sessions.expand', { n: collapsedSessions.hiddenCount })}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                  {collapsedGroupOverflow > 0 && query.trim() === '' && (
                    <button
                      type="button"
                      className={css.overflowBtn}
                      data-group-overflow={bucket.key}
                      onClick={() => {
                        setExpandedAllGroupsInBucket((prev) => {
                          const next = new Set(prev)
                          if (allGroupsExpanded) next.delete(bucket.key)
                          else next.add(bucket.key)
                          return next
                        })
                      }}
                    >
                      {allGroupsExpanded
                        ? t('modelLaunchView.groups.collapse')
                        : t('modelLaunchView.groups.expand', { n: collapsedGroupOverflow })}
                    </button>
                  )}
                </div>
              )}
            </section>
          )
        })}
      </HoverCardGroup>

      <Modal
        open={editTarget !== null}
        onClose={() => { setEditTarget(null) }}
        closeLabel={t('close')}
        title={t('modelLaunchView.editMeta.title')}
        footer={(
          <div className={css.modalFooter}>
            <div>
              {editTarget?.source === 'manual' && (
                <Button variant="outline" disabled={saving} onClick={() => { void submitOverride('reset') }}>
                  {t('modelLaunchView.editMeta.resetAuto')}
                </Button>
              )}
            </div>
            <div className={css.modalFooterRight}>
              <Button variant="outline" disabled={saving} onClick={() => { void submitOverride('hide') }}>
                {t('modelLaunchView.editMeta.hide')}
              </Button>
              <Button variant="outline" disabled={saving} onClick={() => { setEditTarget(null) }}>
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={saving || draftModel.trim() === '' || draftHardware.trim() === ''}
                onClick={() => { void submitOverride('set') }}
              >
                {t('modelLaunchView.editMeta.save')}
              </Button>
            </div>
          </div>
        )}
      >
        <div className={css.modalForm}>
          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor="ml-edit-model">{t('modelLaunchView.field.model')}</label>
            <input
              id="ml-edit-model"
              className={css.fieldInput}
              value={draftModel}
              onChange={(e) => { setDraftModel(e.target.value) }}
              placeholder="deepseek-v4-1-flash"
            />
          </div>
          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor="ml-edit-version">{t('modelLaunchView.field.version')}</label>
            <input
              id="ml-edit-version"
              className={css.fieldInput}
              value={draftVersion}
              onChange={(e) => { setDraftVersion(e.target.value) }}
              placeholder="261214 / preview"
            />
          </div>
          <div className={css.field}>
            <label className={css.fieldLabel} htmlFor="ml-edit-hardware">{t('modelLaunchView.field.hardware')}</label>
            <input
              id="ml-edit-hardware"
              className={css.fieldInput}
              value={draftHardware}
              onChange={(e) => { setDraftHardware(e.target.value) }}
              placeholder="TPU7X / TK300+H20 / TK300 / H30B"
            />
          </div>
        </div>
      </Modal>

      <Modal
        open={createTarget !== null}
        onClose={() => { if (!creatingGroup) setCreateTarget(null) }}
        closeLabel={t('close')}
        title={t('modelLaunchView.newGroup.title')}
        footer={(
          <div className={css.modalFooterRight}>
            <Button variant="outline" disabled={creatingGroup} onClick={() => { setCreateTarget(null) }}>
              {t('cancel')}
            </Button>
            <Button variant="primary" disabled={createBlocked} onClick={() => { void confirmCreateGroup() }}>
              {t('modelLaunchView.newGroup.confirm')}
            </Button>
          </div>
        )}
      >
        {createTarget !== null && (
          <div className={css.modalForm}>
            <div className={css.projectSummary}>
              <strong>{createTarget.model}</strong>
              <span className={css.versionChip}>{createTarget.version}</span>
              <span className={clsx(css.hardwareChip, TONE_CLASS[createTarget.tone])}>{createTarget.hardware}</span>
            </div>
            <div className={css.field}>
              <label className={css.fieldLabel} htmlFor="ml-new-group-name">{t('group.name')}</label>
              <input
                id="ml-new-group-name"
                className={css.fieldInput}
                value={createDraft}
                data-modal-autofocus
                onFocus={(e) => { e.target.select() }}
                onChange={(e) => { setCreateDraft(e.target.value) }}
                onCompositionStart={() => { createComposingRef.current = true }}
                onCompositionEnd={() => { createComposingRef.current = false }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !createComposingRef.current) {
                    e.preventDefault()
                    void confirmCreateGroup()
                  }
                }}
              />
              {createDuplicate && (
                <div className={css.fieldError} role="alert">{t('conflict.named', { name: createTrimmed })}</div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </>
  )
}
