/**
 * Hand-made Session grouping tree, inline creation field, rename modal, and
 * membership derivation for WorkspaceBrowser. Kept separate so WorkspaceBrowser
 * stays a thin wiring layer over master.
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { AnimatedRows, Button, HoverCardGroup, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import type { CustomGroup } from '../stores.ts'
import type { CustomGroupMembership, GroupNode, SessionNode, SessionOrderBy, SessionRowState } from '../tree.ts'
import {
  currentRowSessionId, deriveCustomGroups, orderByRecency, owningCustomGroupKey, pinCurrentBlank,
  reconcileManualOrder, rootSessionId, UNGROUPED_KEY,
} from '../tree.ts'
import { ProjectRowItem, SessionNodeItem } from './Rows.tsx'
import { useDragAutoScroll, useNativeDragAcceptance, workspaceGroupHalf } from './drag-auto-scroll.ts'
import { raiseWatermarks, requiredWatermark, SESSION_WATERMARK_BASE, watermarkRows } from './watermark.ts'
import css from './WorkspaceBrowser.module.css'

/** Direct children initially shown under each model-launch Session. */
const SUBAGENT_ROW_LIMIT = 3

type CustomGroupRow =
  | { kind: 'session'; node: SessionNode }
  | { kind: 'children'; parent: SessionNode; count: number; expanded: boolean }

/** Limit each parent's direct children independently and keep its disclosure after the last visible child. */
function limitedChildRows(sessions: readonly SessionNode[], expanded: ReadonlySet<SessionId>): CustomGroupRow[] {
  const rows: CustomGroupRow[] = []
  let index = 0
  let parent = sessions[index]
  while (parent !== undefined) {
    rows.push({ kind: 'session', node: parent })
    const children: SessionNode[] = []
    let child = sessions[++index]
    while (child?.subagent === true) {
      children.push(child)
      child = sessions[++index]
    }
    const isExpanded = expanded.has(parent.id)
    for (const node of isExpanded ? children : children.slice(0, SUBAGENT_ROW_LIMIT)) {
      rows.push({ kind: 'session', node })
    }
    if (children.length > SUBAGENT_ROW_LIMIT) {
      rows.push({ kind: 'children', parent, count: children.length, expanded: isExpanded })
    }
    parent = child
  }
  return rows
}

/** Parent whose child is beyond the initial visible rows and needs revealing after navigation. */
function hiddenChildParent(sections: readonly GroupNode[], target: SessionId | undefined): SessionId | undefined {
  if (target === undefined) return undefined
  for (const section of sections) {
    let childIndex = 0
    for (const node of section.sessions) {
      childIndex = node.subagent === true ? childIndex + 1 : 0
      if (node.id === target && childIndex > SUBAGENT_ROW_LIMIT) return node.parentId
    }
  }
  return undefined
}

/** In-flight drag across hand-made sections: source section plus the current target. */
interface GroupDragState {
  sessionId: SessionId
  /** Pinned state at drag start; a same-section drop stays inside its own block. */
  pinned: boolean
  /** Section the row started in. */
  from: string
  /** Section under the pointer, or null while outside every target. `id: null` means the section's header. */
  over: { key: string; id: SessionId | null; half: 'before' | 'after' } | null
}

/** In-flight drag of one hand-made section by its own header. */
interface GroupOrderDragState {
  groupId: string
  /** Section under the pointer, with the half that picks the insertion side. The bucket means the end. */
  over: { id: string; half: 'before' | 'after' } | null
}

/** Props for the hand-made Session grouping body and its group-rename dialog. */
export type CustomGroupTreeProps = Pick<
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
  /** Always-mounted Session list snapshot. */
  list: SessionListState
  /** Hand-made groups with the membership the store holds, in display order. */
  groups: readonly CustomGroupMembership[]
  /** Complete members of the ungrouped bucket in the selected order. */
  ungroupedSessionIds: readonly SessionId[]
  /** Model-launch groups drop the ungrouped bucket and limit activity markers. */
  templateMode: boolean
  /** Row order the sections follow; Last-updated ranks them by their newest member. */
  orderBy: SessionOrderBy
  rowState: SessionRowState
  /** Empty-list placeholder rendered when no section has visible rows. */
  empty: ReactNode
  workspaceReady: boolean
  /** Grouping-mode changes replace the view without row motion. */
  animationResetKey: string
  groupExpansion: Readonly<Record<string, boolean>>
  setGroupExpanded: (key: string, expanded: boolean) => void
  /** Save the ungrouped bucket's manual order. */
  setSessionOrder: (accountKey: string, order: readonly SessionId[]) => void
  /** Place one Session in a group, or remove it from every group when `groupId` is absent. */
  moveCustomMember: (sessionId: SessionId, groupId: string | undefined, beforeId?: SessionId) => void
  /** Move one group before another, or to the end when the anchor is absent. */
  moveCustomGroup: (groupId: string, beforeGroupId?: string) => void
  onRenameGroup: (groupId: string, nextName: string) => void
  onDeleteGroup: (groupId: string) => void
  /** Start or reuse a blank Session inside one hand-made group. */
  onCreateInGroup?: (groupId: string) => void
  onSessionRenameRequest: (sessionId: SessionNode['id'], currentTitle: string) => void
  onAcknowledge: (sessionId: SessionId) => void
  revealSessionId?: SessionId | undefined
  onSessionRevealed: (sessionId: SessionId) => void
  home?: string | undefined
}

/**
 * Derive ordered custom-group memberships and the ungrouped bucket from the
 * flat Session list and browser-local group state.
 * @param params - current Session list, stored custom groups/members, order mode, and blank-row info.
 * @returns resolved group memberships and the ordered ungrouped bucket ids.
 */
export function useCustomGroupModels({
  customGroups,
  customMembers,
  allMemberIds,
  flatMemberIds,
  list,
  orderBy,
  orderState,
  sessionOrderByAccount,
  currentBlank,
}: {
  customGroups: readonly CustomGroup[]
  customMembers: Readonly<Record<string, readonly string[]>>
  /** Unfiltered Session ids used to resolve valid group members without dropping collaborator rows kept by "Only mine". */
  allMemberIds?: readonly SessionId[]
  flatMemberIds: readonly SessionId[]
  list: SessionListState
  orderBy: SessionOrderBy
  orderState: { readonly pinnedSessionIds: readonly SessionId[]; readonly archivedSessionIds: readonly SessionId[] }
  sessionOrderByAccount: Readonly<Record<string, readonly string[]>>
  currentBlank: SessionId | undefined
}): {
  customMemberships: readonly CustomGroupMembership[]
  orderedCustomUngroupedSessionIds: readonly SessionId[]
} {
  const membershipSource = allMemberIds ?? flatMemberIds
  const customMemberships = useMemo<CustomGroupMembership[]>(() => {
    // Stored membership survives as plain strings; the Session list is the
    // authority on which of them are real, exactly as saved orders are read.
    const known = new Map(membershipSource.map(id => [id as string, id]))
    return customGroups.map((group) => {
      const members = (customMembers[group.id] ?? []).flatMap((id) => {
        const branded = known.get(id)
        return branded === undefined ? [] : [branded]
      })
      return {
        id: group.id,
        name: group.name,
        ...(group.creator === undefined || group.creator === '' ? {} : { creator: group.creator }),
        // Last-updated orders the rows inside a group too, so a group reads
        // newest-first rather than in the order its members were dragged in.
        sessionIds: orderBy === 'updated' ? orderByRecency(members, list.byId) : members,
      }
    })
  }, [customGroups, customMembers, membershipSource, list.byId, orderBy])

  const customMemberIds = useMemo(
    () => new Set(customMemberships.flatMap(group => group.sessionIds)),
    [customMemberships],
  )
  const customUngroupedMemberIds = useMemo(
    () => flatMemberIds.filter(id => !customMemberIds.has(id)),
    [customMemberIds, flatMemberIds],
  )
  const orderedCustomUngroupedSessionIds = useMemo(() => {
    const baseOrder = orderBy === 'updated'
      ? orderByRecency(customUngroupedMemberIds, list.byId)
      : reconcileManualOrder(customUngroupedMemberIds, sessionOrderByAccount[UNGROUPED_KEY], list.byId, orderState)
    return pinCurrentBlank(
      baseOrder,
      currentBlank !== undefined && customUngroupedMemberIds.includes(currentBlank) ? currentBlank : undefined,
    )
  }, [currentBlank, customUngroupedMemberIds, list.byId, orderBy, orderState, sessionOrderByAccount])

  return { customMemberships, orderedCustomUngroupedSessionIds }
}

/**
 * Inline name field shown above the custom-group list while creating a group.
 * Enter commits a non-empty name; Escape or blur cancels.
 * @param props - current draft value, setter, creation callback, and translator.
 * @returns the input row.
 */
export function NewGroupInput({ draft, onChange, onCancel, onCreate, t }: {
  draft: string
  onChange: (value: string) => void
  onCancel: () => void
  onCreate: (name: string) => void
  t: WorkspaceBrowserProps['t']
}) {
  return (
    <div className={css.newGroupRow}>
      <input
        className={css.newGroupInput}
        value={draft}
        placeholder={t('group.newHint')}
        aria-label={t('group.name')}
        data-modal-autofocus
        onChange={(e) => { onChange(e.target.value) }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            onCancel()
            return
          }
          if (e.key !== 'Enter') return
          const name = draft.trim()
          onCancel()
          if (name !== '') onCreate(name)
        }}
        onBlur={onCancel}
      />
    </div>
  )
}

/** Reorder one id inside an ordered list, appending when the anchor is gone. */
function reorderIds(
  order: readonly SessionId[],
  sessionId: SessionId,
  beforeId: SessionId | undefined,
): SessionId[] {
  const without = order.filter(id => id !== sessionId)
  if (beforeId === undefined || beforeId === sessionId) return [...without, sessionId]
  const at = without.indexOf(beforeId)
  if (at === -1) return [...without, sessionId]
  without.splice(at, 0, sessionId)
  return without
}

/**
 * The hand-made grouping body: one section per user-made group plus the
 * ungrouped bucket. Sections hold no nesting and no Workspace to reorder, so a
 * drag either reorders inside one section or moves a Session into another —
 * the move is the same browser-local write in both directions.
 * @param props - composed slot props (list snapshot, membership, and the store writes).
 * @returns the grouped list body and its group-rename dialog.
 */
export function CustomGroupTree({
  list, groups, ungroupedSessionIds, templateMode, orderBy, rowState, empty,
  useSessionStatus, useSessionAccess, useWorkspaceAccess, useRemoteAccess,
  open, onSessionRenameRequest, usePanelInfo, onAcknowledge,
  setSessionOrder, moveCustomMember, moveCustomGroup, workspaceReady, animationResetKey,
  groupExpansion, setGroupExpanded, onRenameGroup, onDeleteGroup, onCreateInGroup,
  revealSessionId, onSessionRevealed, renderSlot, home, t,
  renderFactorySlot, useContextMenuOpener, useContextMenu,
}: CustomGroupTreeProps) {
  const panelActive = usePanelInfo(info => info.activePanelId !== null)
  const canCreateSession = useRemoteAccess('session/create')
  const statuses = useSessionStatus(s => s)
  const current = panelActive
    ? undefined
    : templateMode
      ? Object.values(list.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
      : currentRowSessionId(list)
  const currentOwner = current === undefined ? undefined : rootSessionId(list, current)
  const revealOwner = revealSessionId === undefined ? undefined : rootSessionId(list, revealSessionId)
  const revealGroup = revealOwner === undefined || !workspaceReady
    ? undefined
    : owningCustomGroupKey(groups, revealOwner)
  const [storedWatermarks, setStoredWatermarks] = useState<Readonly<Record<string, number>>>({})
  const [expandedChildren, setExpandedChildren] = useState<ReadonlySet<SessionId>>(() => new Set())
  const [watermarkMotionKey, setWatermarkMotionKey] = useState(0)
  const [drag, setDrag] = useState<GroupDragState | null>(null)
  const dropCommitted = useRef(false)
  const [orderDrag, setOrderDrag] = useState<GroupOrderDragState | null>(null)
  const orderDropCommitted = useRef(false)
  const [renameTarget, setRenameTarget] = useState<{ groupId: string; storedTitle: string } | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const composingRef = useRef(false)
  const renameTrimmed = renameDraft.trim()
  const renameDuplicate = renameTarget !== null && renameTrimmed !== ''
    && groups.some(group => group.id !== renameTarget.groupId && group.name === renameTrimmed)
  const renameBlocked = renameTarget === null || renameTrimmed === ''
    || renameTrimmed === renameTarget.storedTitle || renameDuplicate
  const confirmRename = (): void => {
    if (renameBlocked) return
    onRenameGroup(renameTarget.groupId, renameTrimmed)
    setRenameTarget(null)
  }

  useNativeDragAcceptance(drag !== null || orderDrag !== null)
  useDragAutoScroll(drag !== null || orderDrag !== null)
  const currentGroup = currentOwner === undefined || !workspaceReady
    ? undefined
    : owningCustomGroupKey(groups, currentOwner)
  useEffect(() => {
    if (currentGroup === undefined || Object.hasOwn(groupExpansion, currentGroup)) return
    setGroupExpanded(currentGroup, true)
  }, [currentGroup, setGroupExpanded, groupExpansion])
  // The bucket stays open unless the user folded it; a new group opens on
  // creation, so an absent key means "open" for both.
  const expandedGroups = useMemo(
    () => [...groups.map(group => group.id), UNGROUPED_KEY].filter(key => groupExpansion[key] ?? true),
    [groupExpansion, groups],
  )
  const sections = useMemo(
    () => deriveCustomGroups(list, groups, rowState, statuses, {
      expandedGroups,
      ungroupedOrder: ungroupedSessionIds,
      orderBy,
      includeSubagents: templateMode,
    }).filter(section => !templateMode || section.key !== UNGROUPED_KEY),
    [list, groups, rowState, statuses, expandedGroups, ungroupedSessionIds, orderBy, templateMode],
  )
  const currentChildParent = templateMode ? hiddenChildParent(sections, current) : undefined
  const revealChildParent = templateMode ? hiddenChildParent(sections, revealSessionId) : undefined
  useEffect(() => {
    if (currentChildParent === undefined && revealChildParent === undefined) return
    setExpandedChildren((previous) => {
      const next = new Set(previous)
      if (currentChildParent !== undefined) next.add(currentChildParent)
      if (revealChildParent !== undefined) next.add(revealChildParent)
      return next.size === previous.size ? previous : next
    })
  }, [current, currentChildParent, revealSessionId, revealChildParent])
  const baselines = new Map(sections.map(section => [section.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(
    section.sessions,
    currentOwner,
    section.key === revealGroup ? revealOwner : undefined,
    templateMode,
  ))]))
  const requiredWatermarks = new Map(
    [...baselines].filter(([key]) => sections.some(section => section.key === key && section.expanded)),
  )
  const sessionWatermarks = raiseWatermarks(storedWatermarks, requiredWatermarks)
  // Raising during render keeps the watermark monotonic without committing a lower frame first.
  if (sessionWatermarks !== storedWatermarks) setStoredWatermarks(marks => raiseWatermarks(marks, requiredWatermarks))
  const dropWatermarks = (key: string): void => {
    if (!Object.hasOwn(storedWatermarks, key)) return
    setStoredWatermarks(marks => Object.fromEntries(Object.entries(marks).filter(([candidate]) => candidate !== key)))
    setWatermarkMotionKey(seq => seq + 1)
  }
  const now = Date.now()
  /** The id a drop should insert before inside one section, or undefined to append. */
  const beforeIdFor = (sectionKey: string, overId: SessionId, half: 'before' | 'after'): SessionId | undefined => {
    if (half === 'before') return overId
    const order = sections.find(section => section.key === sectionKey)?.sessions ?? []
    const index = order.findIndex(candidate => candidate.id === overId)
    return index === -1 ? undefined : order[index + 1]?.id
  }
  const commit = (active: GroupDragState, over: NonNullable<GroupDragState['over']>): void => {
    if (dropCommitted.current) return
    dropCommitted.current = true
    setDrag(null)
    if (orderBy === 'updated') {
      if (over.key === active.from) return
      moveCustomMember(active.sessionId, over.key === UNGROUPED_KEY ? undefined : over.key)
      return
    }
    const beforeId = over.id === null ? undefined : beforeIdFor(over.key, over.id, over.half)
    if (over.key === UNGROUPED_KEY) {
      // Leaving a group is the same write as entering one; a Session already in
      // the bucket only moves inside it.
      if (groups.some(group => group.sessionIds.includes(active.sessionId))) {
        moveCustomMember(active.sessionId, undefined)
        return
      }
      setSessionOrder(UNGROUPED_KEY, reorderIds(ungroupedSessionIds, active.sessionId, beforeId))
      return
    }
    moveCustomMember(active.sessionId, over.key, beforeId)
  }
  /**
   * Apply a group-header drop: insert the dragged group on the dropped side.
   * The bucket holds no order position and stays last, so a drop on it appends.
   */
  const commitOrder = (active: GroupOrderDragState, over: NonNullable<GroupOrderDragState['over']>): void => {
    if (orderDropCommitted.current) return
    orderDropCommitted.current = true
    setOrderDrag(null)
    if (over.id === active.groupId) return
    if (over.id === UNGROUPED_KEY) {
      moveCustomGroup(active.groupId, undefined)
      return
    }
    const ids = groups.map(group => group.id)
    const index = ids.indexOf(over.id)
    /* v8 ignore next -- over.id comes from a rendered section header. */
    if (index === -1) return
    moveCustomGroup(active.groupId, over.half === 'before' ? over.id : ids[index + 1])
  }
  const rowKeys: string[] = sections.length === 0 ? ['empty'] : []
  const rendered = sections.map((section) => {
    const watermark = sessionWatermarks[section.key] ?? SESSION_WATERMARK_BASE
    const collapsed = watermarkRows(section.sessions, baselines.get(section.key) ?? SESSION_WATERMARK_BASE, templateMode)
    const visible = watermarkRows(section.sessions, watermark, templateMode)
    const entries: readonly CustomGroupRow[] = templateMode
      ? limitedChildRows(visible.rows, expandedChildren)
      : visible.rows.map(node => ({ kind: 'session', node }))
    const sessionsExpanded = visible.hiddenCount === 0
    rowKeys.push(`workspace:${section.key}`)
    for (const entry of entries) {
      rowKeys.push(entry.kind === 'session' ? `session:${entry.node.id}` : `children:${entry.parent.id}`)
    }
    if (collapsed.hiddenCount > 0) rowKeys.push(`overflow:${section.key}`)
    const customGroupId = section.customGroupId
    const headerTargeted = drag?.over !== null && drag?.over !== undefined
      && drag.over.key === section.key && drag.over.id === null
    const orderMarker = orderDrag?.over !== null && orderDrag?.over !== undefined
      && orderDrag.over.id === section.key
      ? orderDrag.over.half
      : null
    const orderDragProps = customGroupId === undefined || orderBy !== 'manual'
      ? undefined
      : {
        start: () => {
          orderDropCommitted.current = false
          setOrderDrag({ groupId: section.key, over: null })
        },
        end: () => {
          if (orderDrag?.over !== null && orderDrag?.over !== undefined) commitOrder(orderDrag, orderDrag.over)
          else setOrderDrag(null)
          orderDropCommitted.current = false
        },
      }
    return (
      <div
        key={section.key}
        className={clsx(
          css.groupSection,
          headerTargeted && css.groupDropTarget,
          orderMarker === 'before' && css.workspaceDropBefore,
          orderMarker === 'after' && css.workspaceDropAfter,
        )}
        onDragOver={(drag === null && orderDrag === null)
          ? undefined
          : (e) => {
            e.preventDefault()
            e.stopPropagation()
            if (orderDrag !== null) {
              // A hand-made header picks the side the pointer is on; the bucket
              // is last, so hovering it means the end of the group order.
              // Read the pointer side here: the event's `currentTarget` is null
              // by the time a deferred state updater runs.
              const half = customGroupId === undefined ? 'before' : workspaceGroupHalf(e)
              setOrderDrag(active => active === null ? active : {
                ...active, over: { id: section.key, half },
              })
              return
            }
            // A row's own handler owns the pointer while it is over that row,
            // so only a genuine header hit re-targets the whole section.
            if (e.target instanceof Element && e.target.closest('[data-row-key^="session:"]') !== null) {
              if (orderBy !== 'manual') {
                setDrag(active => active === null || active.from !== section.key
                  ? active
                  : { ...active, over: null })
              }
              return
            }
            setDrag((active) => {
              if (active === null) return active
              if (orderBy !== 'manual' && active.from === section.key) return { ...active, over: null }
              return { ...active, over: { key: section.key, id: null, half: 'after' } }
            })
          }}
        onDrop={(drag === null && orderDrag === null)
          ? undefined
          : (e) => {
            e.preventDefault()
            e.stopPropagation()
            if (orderDrag !== null) {
              if (orderDrag.over !== null) commitOrder(orderDrag, orderDrag.over)
              return
            }
            if (drag !== null && drag.over !== null) commit(drag, drag.over)
          }}
      >
        <ProjectRowItem
          group={section}
          showCreator={templateMode}
          useWorkspaceAccess={useWorkspaceAccess}
          t={t}
          drag={orderDragProps}
          renderFactorySlot={renderFactorySlot}
          useContextMenuOpener={useContextMenuOpener}
          useContextMenu={useContextMenu}
          onToggle={() => {
            if (section.expanded) dropWatermarks(section.key)
            setGroupExpanded(section.key, !section.expanded)
          }}
          actions={customGroupId === undefined
            ? undefined
            : {
              ...(canCreateSession && onCreateInGroup !== undefined
                ? { create: () => { onCreateInGroup(customGroupId) } }
                : {}),
              rename: () => {
                setRenameTarget({ groupId: customGroupId, storedTitle: section.label })
                setRenameDraft(section.label)
              },
              delete: () => { onDeleteGroup(customGroupId) },
            }}
        />
        {section.expanded && visible.rows.length > 0 && (
          <div role="group">
            {entries.map((entry) => {
              if (entry.kind === 'children') {
                return (
                  <button
                    key={`children:${entry.parent.id}`}
                    type="button"
                    className={clsx(css.sessionOverflowButton, css.subagentOverflowButton)}
                    data-row-key={`children:${entry.parent.id}`}
                    aria-label={t('subagents.toggle.aria', { name: entry.parent.title || t('session.untitled') })}
                    aria-expanded={entry.expanded}
                    onClick={() => {
                      setExpandedChildren((previous) => {
                        const next = new Set(previous)
                        if (entry.expanded) next.delete(entry.parent.id)
                        else next.add(entry.parent.id)
                        return next
                      })
                      setWatermarkMotionKey(seq => seq + 1)
                    }}
                  >
                    {entry.expanded ? t('subagents.collapse') : t('subagents.expand', { n: entry.count })}
                  </button>
                )
              }
              const node = entry.node
              // A same-section drop stays inside the row's own pinned block; a
              // cross-section drop is a move and any row accepts it.
              const accepts = node.subagent !== true && drag !== null && (
                drag.from !== section.key || (orderBy === 'manual' && drag.pinned === node.pinned)
              )
              return (
                <SessionNodeItem
                  key={node.id}
                  node={node}
                  runningOnly={templateMode}
                  currentId={current}
                  now={now}
                  onOpen={open}
                  onRenameRequest={onSessionRenameRequest}
                  onAcknowledge={onAcknowledge}
                  renderSlot={renderSlot}
                  renderFactorySlot={renderFactorySlot}
                  useContextMenuOpener={useContextMenuOpener}
                  useContextMenu={useContextMenu}
                  onReveal={node.id === revealSessionId && section.key === revealGroup
                    ? (revealed) => { onSessionRevealed(revealed.id) }
                    : undefined}
                  drag={{
                    start: () => {
                      dropCommitted.current = false
                      setDrag({
                        sessionId: node.id, pinned: node.pinned, from: section.key, over: null,
                      })
                    },
                    active: accepts,
                    marker: orderBy === 'manual' && drag !== null && drag.over?.id === node.id
                      ? drag.over.half
                      : null,
                    hover: (half) => {
                      if (!accepts) return
                      setDrag(active => active === null ? active : {
                        ...active,
                        over: orderBy === 'manual'
                          ? { key: section.key, id: node.id, half: node.blank ? 'after' : half }
                          : { key: section.key, id: null, half: 'after' },
                      })
                    },
                    drop: (half) => {
                      if (!accepts) return
                      commit(drag, orderBy === 'manual'
                        ? { key: section.key, id: node.id, half: node.blank ? 'after' : half }
                        : { key: section.key, id: null, half: 'after' })
                    },
                    end: () => {
                      if (drag !== null && drag.over !== null) commit(drag, drag.over)
                      else setDrag(null)
                      dropCommitted.current = false
                    },
                  }}
                  home={home}
                  useSessionAccess={useSessionAccess}
                  t={t}
                />
              )
            })}
          </div>
        )}
        {collapsed.hiddenCount > 0 && (
          <button
            type="button"
            className={css.sessionOverflowButton}
            data-row-key={`overflow:${section.key}`}
            aria-expanded={sessionsExpanded}
            onClick={() => {
              if (sessionsExpanded) {
                dropWatermarks(section.key)
                return
              }
              // One press reveals the whole group: the label states everything
              // the limit hides, so stepping the watermark would break the promise.
              setStoredWatermarks(marks => ({ ...marks, [section.key]: Infinity }))
              setWatermarkMotionKey(seq => seq + 1)
            }}
          >
            {sessionsExpanded ? t('sessions.collapse') : t('sessions.expand', { n: visible.hiddenCount })}
          </button>
        )}
      </div>
    )
  })
  return (
    <>
      <HoverCardGroup className={clsx(css.treeBody, css.wide)}>
        <AnimatedRows
          className={clsx(css.list, css.flatList)}
          label={t('section.sessions')}
          rowKeys={rowKeys}
          ready={list.phase === 'ready' && workspaceReady && drag === null}
          resetKey={JSON.stringify([animationResetKey, watermarkMotionKey])}
        >
          {sections.length === 0 && empty}
          {rendered}
        </AnimatedRows>
        <span className={css.fade} />
      </HoverCardGroup>
      <Modal
        open={renameTarget !== null}
        onClose={() => { setRenameTarget(null) }}
        closeLabel={t('close')}
        title={t('group.rename.title')}
        footer={(
          <>
            <Button variant="outline" onClick={() => { setRenameTarget(null) }}>{t('cancel')}</Button>
            <Button variant="primary" disabled={renameBlocked} onClick={confirmRename}>{t('rename')}</Button>
          </>
        )}
      >
        <input
          className={css.renameInput}
          value={renameDraft}
          aria-label={t('group.name')}
          data-modal-autofocus
          onFocus={(e) => { e.target.select() }}
          onChange={(e) => { setRenameDraft(e.target.value) }}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composingRef.current) {
              e.preventDefault()
              confirmRename()
            }
          }}
        />
        {renameDuplicate && (
          <div className={css.renameError} role="alert">{t('conflict.named', { name: renameTrimmed })}</div>
        )}
      </Modal>
    </>
  )
}
