// @vitest-environment jsdom
/**
 * Desktop notification for a finished Turn: attribution filtering, the
 * running→stopped edge, and the permission gate. The browser surface itself is
 * injected, so these cases stay independent of a real `Notification`.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  TurnNotifier,
  TurnRunningEdges,
  shouldNotifyTurnFinished,
  type TurnNoticeFacts,
  type TurnNoticePermission,
} from '../src/client/notifications.ts'

const facts = (over: Partial<TurnNoticeFacts> = {}): TurnNoticeFacts => ({
  sessionId: 'session-1',
  title: '模型上线测试',
  initiator: 'liyang.112',
  viewer: 'liyang.112',
  watching: false,
  ...over,
})

describe('shouldNotifyTurnFinished', () => {
  it('keeps every completion when either side has no recorded identity', () => {
    expect(shouldNotifyTurnFinished(facts({ viewer: undefined }))).toBe(true)
    expect(shouldNotifyTurnFinished(facts({ initiator: undefined }))).toBe(true)
    expect(shouldNotifyTurnFinished(facts({ viewer: undefined, initiator: undefined }))).toBe(true)
  })

  it('notifies only the recorded initiator', () => {
    expect(shouldNotifyTurnFinished(facts())).toBe(true)
    expect(shouldNotifyTurnFinished(facts({ viewer: 'zhangsan' }))).toBe(false)
  })

  it('stays quiet while the operator is already watching that Turn', () => {
    expect(shouldNotifyTurnFinished(facts({ watching: true }))).toBe(false)
  })
})

describe('TurnRunningEdges', () => {
  it('reports only true→false transitions and ignores the first observation', () => {
    const edges = new TurnRunningEdges()
    expect(edges.observe('s1', false)).toBe(false)
    expect(edges.observe('s1', true)).toBe(false)
    expect(edges.observe('s1', true)).toBe(false)
    expect(edges.observe('s1', false)).toBe(true)
    expect(edges.observe('s1', false)).toBe(false)
  })

  it('forgets Sessions the list no longer carries, so a reappearing one baselines again', () => {
    const edges = new TurnRunningEdges()
    edges.observe('s1', true)
    edges.retain(new Set())
    expect(edges.observe('s1', false)).toBe(false)
  })
})

describe('TurnNotifier', () => {
  const sink = (permission: TurnNoticePermission) => {
    const shown: Array<{ title: string; body: string; sessionId: string }> = []
    return {
      shown,
      sink: {
        permission: () => permission,
        show: (notice: { title: string; body: string; sessionId: string }) => { shown.push(notice) },
      },
    }
  }
  const copy = (value: TurnNoticeFacts) => ({ title: `T:${String(value.title)}`, body: 'B' })

  it('stays silent without granted permission', () => {
    for (const permission of ['default', 'denied', 'unsupported'] as const) {
      const { shown, sink: surface } = sink(permission)
      expect(new TurnNotifier(surface, copy).notify(facts(), () => {})).toBe(false)
      expect(shown).toHaveLength(0)
    }
  })

  it('carries the localized copy and the owning Session', () => {
    const { shown, sink: surface } = sink('granted')
    const notifier = new TurnNotifier(surface, copy)
    expect(notifier.notify(facts(), () => {})).toBe(true)
    expect(shown).toEqual([{ title: 'T:模型上线测试', body: 'B', sessionId: 'session-1' }])
  })

  it('stays silent for another initiator', () => {
    const { shown, sink: surface } = sink('granted')
    const notifier = new TurnNotifier(surface, copy)
    expect(notifier.notify(facts({ viewer: 'zhangsan' }), () => {})).toBe(false)
    expect(shown).toHaveLength(0)
  })

  it('exposes the activation callback to the surface', () => {
    const opened: string[] = []
    const notifier = new TurnNotifier({
      permission: () => 'granted',
      show: (_notice, onActivate) => { onActivate() },
    }, copy)
    notifier.notify(facts(), () => { opened.push('session-1') })
    vi.restoreAllMocks()
    expect(opened).toEqual(['session-1'])
  })
})
