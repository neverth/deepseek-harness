// @vitest-environment jsdom
/**
 * Sidebar Session-row initiator badge and hover line on `template=modellaunch`,
 * plus hand-made group creator adoption in the workspace view store.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh } from '../src/client/locales.ts'
import { SessionInitiatorHover, SessionInitiatorTrailing } from '../src/client/SessionInitiatorBadge.tsx'
import { createWorkspaceViewStore } from '../src/client/stores.ts'

afterEach(cleanup)

const t = makeTranslate(zh, commonZh)

function sessionListWith(sessionId: SessionId, sessionInitiator: string | null): SessionListState {
  return {
    ids: [sessionId],
    byId: {
      [sessionId]: {
        id: sessionId,
        displayTitle: 'Test',
        updatedAt: 1,
        running: false,
        blank: false,
        retainedBy: {},
        projectionValues: { sessionInitiator },
      },
    },
    phase: 'ready',
    projectionsBySession: {},
  } as never as SessionListState
}

describe('SessionInitiatorBadge', () => {
  it('renders trailing and hover labels only on template=modellaunch when sessionInitiator is set', () => {
    const id = SessionId('s1')
    const list = sessionListWith(id, 'liyang.112')
    const useSessions = (<S,>(select: (s: SessionListState) => S) => select(list)) as never
    const useLaunch = (launch: WorkspaceLaunch) =>
      (<S,>(select: (v: WorkspaceLaunch) => S) => select(launch)) as never

    const plainTrailingProps = {
      sessionId: id,
      useSessions,
      useLaunch: useLaunch({ groupId: undefined, template: undefined }),
      t,
    } as Parameters<typeof SessionInitiatorTrailing>[0]
    const plainTrailing = render(<SessionInitiatorTrailing {...plainTrailingProps} />)
    expect(plainTrailing.container.firstChild).toBeNull()

    const modellaunchTrailingProps = {
      sessionId: id,
      useSessions,
      useLaunch: useLaunch({ groupId: 'custom:1', template: 'modellaunch' }),
      t,
    } as Parameters<typeof SessionInitiatorTrailing>[0]
    const modellaunchTrailing = render(<SessionInitiatorTrailing {...modellaunchTrailingProps} />)
    expect(modellaunchTrailing.container.querySelector('[data-session-initiator]')?.getAttribute('aria-label')).toBe('发起人：liyang.112')

    const modellaunchHoverProps = {
      sessionId: id,
      useSessions,
      useLaunch: useLaunch({ groupId: 'custom:1', template: 'modellaunch' }),
      t,
    } as Parameters<typeof SessionInitiatorHover>[0]
    const modellaunchHover = render(<SessionInitiatorHover {...modellaunchHoverProps} />)
    expect(modellaunchHover.container.querySelector('[data-session-initiator-hover]')?.textContent).toBe('发起人：liyang.112')
  })

  it('stores and adopts hand-made group creator without overwriting an existing one', () => {
    const store = createWorkspaceViewStore().create()
    store.actions.createCustomGroup('本地分组', 'alice')
    expect(store.getSnapshot().customGroups[0]).toEqual({ id: 'custom:1', name: '本地分组', creator: 'alice' })

    // Existing group with creator keeps its creator; new Host group brings its creator.
    store.actions.adoptHostGroups([
      { id: 'custom:1', name: '本地分组', sessionIds: [], creator: 'other' },
      { id: 'custom:2', name: '远端分组', sessionIds: ['s1'], creator: 'bob' },
    ])
    expect(store.getSnapshot().customGroups).toEqual([
      { id: 'custom:1', name: '本地分组', creator: 'alice' },
      { id: 'custom:2', name: '远端分组', creator: 'bob' },
    ])
  })
})
