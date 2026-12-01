/** Pure tests for "Only mine" sidebar filtering and deep-link fallback. */
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { CustomGroup } from '../src/client/stores.ts'
import {
  filterCustomGroupsForActor,
  filterUngroupedSessionsForActor,
  shouldFallbackToAllForGroup,
} from '../src/client/only-mine.ts'

const sid = (value: string): SessionId => SessionId(value)

function summary(id: string, initiator?: string, blank = false): SessionSummary {
  return {
    id: sid(id),
    displayTitle: id,
    running: false,
    retainedBy: { mainView: 0 },
    blank,
    updatedAt: 1,
    ...(initiator === undefined ? {} : { projectionValues: { sessionInitiator: initiator } }),
  }
}

describe('modellaunch "Only mine" sidebar filter', () => {
  const groups: CustomGroup[] = [
    { id: 'custom:1', name: 'mine-created', creator: 'liyang.112' },
    { id: 'custom:2', name: 'collab-group', creator: 'alice' },
    { id: 'custom:42', name: 'other-group', creator: 'bob' },
  ]
  const customMembers: Record<string, readonly string[]> = {
    'custom:1': ['s1', 's2'],
    'custom:2': ['s3', 's4'],
    'custom:42': ['s5'],
  }
  const sessionsById: Record<string, SessionSummary> = {
    s1: summary('s1', 'liyang.112'),
    s2: summary('s2', 'alice'),
    s3: summary('s3', 'alice'),
    s4: summary('s4', 'liyang.112'),
    s5: summary('s5', 'bob'),
    s6: summary('s6', 'liyang.112'),
    s7: summary('s7', 'bob'),
    blank: summary('blank', undefined, true),
  }

  it('returns everything unchanged when onlyMine is false or actor is unset', () => {
    expect(filterCustomGroupsForActor({
      groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: false,
    })).toEqual({ groups, customMembers })
    expect(filterCustomGroupsForActor({
      groups, customMembers, sessionsById, actor: undefined, onlyMine: true,
    })).toEqual({ groups, customMembers })
  })

  it('keeps groups created by the actor (all members) and foreign groups containing actor sessions (actor members only)', () => {
    const result = filterCustomGroupsForActor({
      groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })
    expect(result.groups.map(group => group.id)).toEqual(['custom:1', 'custom:2'])
    expect(result.customMembers['custom:1']).toEqual(['s1', 's2'])
    expect(result.customMembers['custom:2']).toEqual(['s4'])
  })

  it('filters ungrouped sessions to the actor while retaining the active blank draft', () => {
    expect(filterUngroupedSessionsForActor(
      [sid('s6'), sid('s7'), sid('blank')],
      sessionsById,
      'liyang.112',
      true,
      sid('blank'),
    )).toEqual([sid('s6'), sid('blank')])
  })

  it('requests fallback to "Show all" when deep-linked group=custom:42 is unrelated to the actor', () => {
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:42', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(true)
    // Own group or collaborator group needs no fallback.
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:1', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:2', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
    // Already showing all, or unknown group, needs no fallback.
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:42', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: false,
    })).toBe(false)
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:999', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
  })
})
