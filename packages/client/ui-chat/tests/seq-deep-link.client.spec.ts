// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { ChatNavigation, type ChatNavigationInput } from '../src/client/chat/use-chat-navigation.ts'
import { ChatReading } from '../src/client/chat/use-chat-reading.ts'
import type { ChatViewport, ViewportLanding } from '../src/client/chat/use-chat-viewport.ts'
import { ScrollFollow } from '../src/client/chat/use-scroll-follow.ts'

function landing(anchorKey: string): ViewportLanding {
  return {
    metrics: { top: 100, height: 400, floor: 200 },
    position: { anchorKey, anchorTop: 24, scrollTop: 100 },
    turn: null,
  }
}

describe('ChatNavigation.navigateToSeq', () => {
  it('lands directly on an already-loaded anchor without paging history', () => {
    const scrollToAnchorKey = vi.fn((key: string) => landing(key))
    const viewport = {
      scrollToAnchorKey,
      beginPreserving: vi.fn(),
      stopPreserving: vi.fn(),
      cancelHistoryPrepend: vi.fn(),
    } as unknown as ChatViewport
    const reading = {
      pending: false,
      followingTail: true,
      acceptNavigation: vi.fn(),
      pauseFollowing: vi.fn(),
    } as unknown as ChatReading
    const loadThrough = vi.fn(async () => {})
    const input: ChatNavigationInput = {
      firstSeq: SessionSeq(10),
      hasMore: true,
      loadingOlder: false,
      historyLoadStatus: 'idle',
      isOpen: true,
      loadOlder: vi.fn(),
      consumeOlder: vi.fn(() => false),
      loadThrough,
      resolveSeqAnchor: seq => (seq === SessionSeq(42) ? 'node:42' : null),
    }
    const nav = new ChatNavigation(viewport, reading, input, vi.fn())

    nav.navigateToSeq(SessionSeq(42))

    expect(loadThrough).not.toHaveBeenCalled()
    expect(scrollToAnchorKey).toHaveBeenCalledWith('node:42')
    expect(reading.acceptNavigation).toHaveBeenCalledOnce()
    expect(nav.jumping).toBe(false)
  })

  it('pages older history through loadThrough when target seq precedes firstSeq, then lands on reconcile', async () => {
    const scrollToAnchorKey = vi.fn((key: string) => landing(key))
    const viewport = {
      scrollToAnchorKey,
      beginPreserving: vi.fn(),
      stopPreserving: vi.fn(),
      cancelHistoryPrepend: vi.fn(),
    } as unknown as ChatViewport
    const reading = {
      pending: false,
      followingTail: true,
      acceptNavigation: vi.fn(),
      pauseFollowing: vi.fn(),
    } as unknown as ChatReading
    let resolveLoad!: () => void
    const loadThrough = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    let firstSeq: SessionSeq = SessionSeq(100)
    const makeInput = (): ChatNavigationInput => ({
      firstSeq,
      hasMore: true,
      loadingOlder: false,
      historyLoadStatus: 'idle',
      isOpen: true,
      loadOlder: vi.fn(),
      consumeOlder: vi.fn(() => false),
      loadThrough,
      resolveSeqAnchor: seq => (firstSeq <= seq ? `node:${seq}` : null),
    })
    const nav = new ChatNavigation(viewport, reading, makeInput(), vi.fn())

    nav.navigateToSeq(SessionSeq(20))
    expect(nav.jumping).toBe(true)
    expect(loadThrough).toHaveBeenCalledWith(SessionSeq(20))
    expect(reading.pauseFollowing).toHaveBeenCalledOnce()

    // Older history arrives and covers seq=20.
    firstSeq = SessionSeq(10)
    nav.setInput(makeInput())
    resolveLoad()
    await Promise.resolve()
    await Promise.resolve()
    await new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve() }) })

    expect(scrollToAnchorKey).toHaveBeenCalledWith('node:20')
    expect(reading.acceptNavigation).toHaveBeenCalledOnce()
    expect(nav.jumping).toBe(false)
  })
})

describe('ChatReading manual scroll commit notifications', () => {
  it('notifies connectCommitted when manual scrolling settles away from tail and when returning to tail', () => {
    vi.useFakeTimers()
    try {
      let top = 100
      const viewport = {
        latestTurn: 2,
        readScroll: () => ({ metrics: { top, height: 400, floor: 500 }, movedByReader: true }),
        capturePosition: () => ({ anchorKey: 'node:42', anchorTop: 12, scrollTop: top }),
        acknowledge: vi.fn(),
        readVisibleTurn: () => 1,
        scrollToBottom: () => ({ metrics: { top: 500, height: 400, floor: 500 }, position: null, turn: 2 }),
      } as unknown as ChatViewport
      const store = { read: () => null, save: vi.fn() }
      const reading = new ChatReading(
        viewport,
        store,
        { initialized: true, followingTail: true, activeTurn: 2 },
        vi.fn(),
        new ScrollFollow(true, 24),
      )
      const committed = vi.fn()
      reading.connectCommitted(committed)

      // Manual scroll up away from bottom settles after sample interval.
      reading.onScroll({ metrics: { top: 100, height: 400, floor: 500 }, movedByReader: true })
      vi.advanceTimersByTime(500)
      expect(committed).toHaveBeenCalledWith({
        followingTail: false,
        position: { anchorKey: 'node:42', anchorTop: 12, scrollTop: 100 },
      })

      // Manual scroll back to bottom clears the position.
      committed.mockClear()
      top = 500
      reading.onScroll({ metrics: { top: 500, height: 400, floor: 500 }, movedByReader: true })
      expect(committed).toHaveBeenCalledWith({ followingTail: true, position: null })
    } finally {
      vi.useRealTimers()
    }
  })
})
