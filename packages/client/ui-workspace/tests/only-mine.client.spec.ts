/** Pure tests for "Only mine" sidebar filtering and deep-link fallback. */
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { CustomGroup } from '../src/client/stores.ts'
import {
  filterCustomGroupsForActor,
  filterUngroupedSessionsForActor,
  shouldFallbackToAllForGroup,
  shouldFallbackToAllForSession,
} from '../src/client/only-mine.ts'

const sid = (value: string): SessionId => SessionId(value)

function summary(
  id: string,
  initiator?: string,
  blank = false,
  participants?: readonly string[],
): SessionSummary {
  const projectionValues = {
    ...(initiator === undefined ? {} : { sessionInitiator: initiator }),
    ...(participants === undefined ? {} : { sessionParticipants: participants }),
  }
  return {
    id: sid(id),
    displayTitle: id,
    running: false,
    retainedBy: { mainView: 0 },
    blank,
    updatedAt: 1,
    ...(Object.keys(projectionValues).length === 0 ? {} : { projectionValues }),
  }
}

describe('modellaunch "Only mine" sidebar filter', () => {
  const groups: CustomGroup[] = [
    { id: 'custom:1', name: 'mine-created', creator: 'liyang.112' },
    { id: 'custom:2', name: 'collab-group', creator: 'alice' },
    { id: 'custom:3', name: 'participated-group', creator: 'charlie' },
    { id: 'custom:42', name: 'other-group', creator: 'bob' },
  ]
  const customMembers: Record<string, readonly string[]> = {
    'custom:1': ['s1', 's2'],
    'custom:2': ['s3', 's4'],
    'custom:3': ['s8', 's9'],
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
    s8: summary('s8', 'charlie', false, ['charlie', 'liyang.112']),
    s9: summary('s9', 'charlie', false, ['charlie']),
    s10: summary('s10', 'bob', false, ['bob', 'liyang.112']),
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

  it('keeps groups created by the actor (all members) and foreign groups containing actor-initiated or actor-participated sessions', () => {
    const result = filterCustomGroupsForActor({
      groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })
    expect(result.groups.map(group => group.id)).toEqual(['custom:1', 'custom:2', 'custom:3'])
    expect(result.customMembers['custom:1']).toEqual(['s1', 's2'])
    expect(result.customMembers['custom:2']).toEqual(['s4'])
    expect(result.customMembers['custom:3']).toEqual(['s8'])
  })

  it('filters ungrouped sessions to actor-initiated and actor-participated rows while retaining the active blank draft', () => {
    expect(filterUngroupedSessionsForActor(
      [sid('s6'), sid('s7'), sid('s10'), sid('blank')],
      sessionsById,
      'liyang.112',
      true,
      sid('blank'),
    )).toEqual([sid('s6'), sid('s10'), sid('blank')])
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
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:3', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
    // Already showing all, or unknown group, needs no fallback.
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:42', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: false,
    })).toBe(false)
    expect(shouldFallbackToAllForGroup({
      groupId: 'custom:999', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
  })

  it('requests fallback to "Show all" when a deep-linked session is hidden by "Only mine"', () => {
    expect(shouldFallbackToAllForSession({
      sessionId: 's5', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(true)
    expect(shouldFallbackToAllForSession({
      sessionId: 's9', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(true)
    // Own initiated, participated, or collaborator inside actor-created group needs no fallback.
    expect(shouldFallbackToAllForSession({
      sessionId: 's4', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
    expect(shouldFallbackToAllForSession({
      sessionId: 's8', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
    expect(shouldFallbackToAllForSession({
      sessionId: 's2', groups, customMembers, sessionsById, actor: 'liyang.112', onlyMine: true,
    })).toBe(false)
  })
})
