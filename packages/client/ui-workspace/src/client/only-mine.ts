/**
 * Pure filtering helpers for the `template=modellaunch` sidebar "Only mine"
 * toggle and its deep-link fallback (`?group=custom:N`).
 * @module @deepseek-ai/dsh-client-ui-workspace/client/only-mine
 */

import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { CustomGroup } from './stores.ts'

/**
 * Whether one Session is directly related to `actor` (recorded initiator,
 * recorded message participant, or current blank draft being composed by this browser).
 * @param summary - Session list entry, or undefined when not yet loaded.
 * @param actor - normalized operator email prefix.
 * @param currentBlankId - current blank Session kept visible while drafting.
 * @returns true when the Session belongs to `actor`.
 */
export function isSessionRelatedToActor(
  summary: SessionSummary | undefined,
  actor: string,
  currentBlankId?: SessionId,
): boolean {
  if (summary === undefined) return false
  if (currentBlankId !== undefined && summary.id === currentBlankId) return true
  if (summary.projectionValues?.sessionInitiator === actor) return true
  const participants = summary.projectionValues?.sessionParticipants
  return Array.isArray(participants) && participants.includes(actor)
}

/**
 * Whether one hand-made group is related to `actor`: either created by `actor`
 * or containing at least one Session initiated or participated in by `actor`.
 * @param group - hand-made group record.
 * @param memberIds - root Session ids belonging to `group`.
 * @param sessionsById - current Session summaries keyed by id.
 * @param actor - normalized operator email prefix.
 * @param currentBlankId - optional current blank Session id.
 * @returns true when `group` should appear under "Only mine".
 */
export function isCustomGroupRelatedToActor(
  group: CustomGroup,
  memberIds: readonly string[],
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  actor: string,
  currentBlankId?: SessionId,
): boolean {
  if (group.creator === actor) return true
  return memberIds.some(id => isSessionRelatedToActor(sessionsById[id], actor, currentBlankId))
}

/** Input to {@link filterCustomGroupsForActor}. */
export interface FilterCustomGroupsInput {
  readonly groups: readonly CustomGroup[]
  readonly customMembers: Readonly<Record<string, readonly string[]>>
  readonly sessionsById: Readonly<Record<string, SessionSummary | undefined>>
  readonly actor: string | undefined
  readonly onlyMine: boolean
  readonly currentBlankId?: SessionId | undefined
}

/** Filtered groups and per-group member lists for the sidebar tree. */
export interface FilteredCustomGroupsResult {
  readonly groups: readonly CustomGroup[]
  readonly customMembers: Readonly<Record<string, readonly string[]>>
}

/**
 * Filter hand-made groups and their member lists for the "Only mine" mode.
 *
 * When `onlyMine` is false or `actor` is unset, every group and member passes
 * through unchanged. When active:
 * - Groups created by `actor` keep all of their members (collaborator follow-ups
 *   inside the operator's task group stay visible).
 * - Other groups remain visible only when they contain at least one Session
 *   initiated by `actor`, showing only those related members.
 * @param input - groups, memberships, summaries, and active filter state.
 * @returns filtered groups and member map.
 */
export function filterCustomGroupsForActor({
  groups,
  customMembers,
  sessionsById,
  actor,
  onlyMine,
  currentBlankId,
}: FilterCustomGroupsInput): FilteredCustomGroupsResult {
  if (!onlyMine || actor === undefined) return { groups, customMembers }
  const keptGroups: CustomGroup[] = []
  const keptMembers: Record<string, readonly string[]> = {}
  for (const group of groups) {
    const members = customMembers[group.id] ?? []
    if (!isCustomGroupRelatedToActor(group, members, sessionsById, actor, currentBlankId)) continue
    keptGroups.push(group)
    keptMembers[group.id] = group.creator === actor
      ? members
      : members.filter(id => isSessionRelatedToActor(sessionsById[id], actor, currentBlankId))
  }
  return { groups: keptGroups, customMembers: keptMembers }
}

/**
 * Filter ungrouped Session ids for the "Only mine" mode.
 * @param memberIds - flat Session ids outside custom groups.
 * @param sessionsById - current Session summaries keyed by id.
 * @param actor - normalized operator email prefix.
 * @param onlyMine - whether the filter is enabled.
 * @param currentBlankId - current blank Session id kept visible.
 * @returns filtered Session ids.
 */
export function filterUngroupedSessionsForActor(
  memberIds: readonly SessionId[],
  sessionsById: Readonly<Record<string, SessionSummary | undefined>>,
  actor: string | undefined,
  onlyMine: boolean,
  currentBlankId?: SessionId,
): readonly SessionId[] {
  if (!onlyMine || actor === undefined) return memberIds
  return memberIds.filter(id => isSessionRelatedToActor(sessionsById[id], actor, currentBlankId))
}

/**
 * Whether a deep-linked group (`?group=custom:N`) requires falling back from
 * "Only mine" to "Show all" so the sidebar can reveal and focus it.
 * @param params - current group id, groups, memberships, summaries, actor, and filter flag.
 * @returns true when the target group exists but would be hidden by "Only mine".
 */
export function shouldFallbackToAllForGroup(params: {
  readonly groupId: string | undefined
  readonly groups: readonly CustomGroup[]
  readonly customMembers: Readonly<Record<string, readonly string[]>>
  readonly sessionsById: Readonly<Record<string, SessionSummary | undefined>>
  readonly actor: string | undefined
  readonly onlyMine: boolean
}): boolean {
  const { groupId, groups, customMembers, sessionsById, actor, onlyMine } = params
  if (!onlyMine || actor === undefined || groupId === undefined) return false
  const target = groups.find(group => group.id === groupId)
  if (target === undefined) return false
  return !isCustomGroupRelatedToActor(target, customMembers[target.id] ?? [], sessionsById, actor)
}

/**
 * Whether a deep-linked Session (`?session=<id>`) requires falling back from
 * "Only mine" to "Show all" so the sidebar reveals the linked Session.
 * @param params - target session id, groups, memberships, summaries, actor, and filter flag.
 * @returns true when the target Session exists in the list but would be hidden by "Only mine".
 */
export function shouldFallbackToAllForSession(params: {
  readonly sessionId: string | undefined
  readonly groups: readonly CustomGroup[]
  readonly customMembers: Readonly<Record<string, readonly string[]>>
  readonly sessionsById: Readonly<Record<string, SessionSummary | undefined>>
  readonly actor: string | undefined
  readonly onlyMine: boolean
}): boolean {
  const { sessionId, groups, customMembers, sessionsById, actor, onlyMine } = params
  if (!onlyMine || actor === undefined || sessionId === undefined) return false
  const summary = sessionsById[sessionId]
  if (summary === undefined) return false
  if (isSessionRelatedToActor(summary, actor)) return false
  const rootId = summary.parentId ?? sessionId
  const rootSummary = sessionsById[rootId]
  if (rootSummary !== undefined && isSessionRelatedToActor(rootSummary, actor)) return false
  const ownerGroup = groups.find(group => customMembers[group.id]?.includes(rootId))
  if (ownerGroup !== undefined && ownerGroup.creator === actor) return false
  return true
}
