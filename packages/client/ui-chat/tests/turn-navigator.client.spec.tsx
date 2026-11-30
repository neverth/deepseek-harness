// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { TurnNavigator } from '../src/client/chat/TurnNavigator.tsx'
import type { TurnRailItem } from '../src/client/chat/turn-rail-items.ts'
import { zh } from '../src/client/locale.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  observers.length = 0
})

const t = makeTranslate(zh, commonZh)

function item(turn: number, prompt: string, loaded: boolean): TurnRailItem {
  return {
    turn,
    prompt,
    response: '',
    anchor: loaded
      ? { kind: 'loaded', key: `turn:${String(turn)}` }
      : { kind: 'unloaded', seq: SessionSeq(turn) },
  }
}

/** jsdom has no layout: hand the margin and panel measurements explicit rectangles. */
function domRect(left: number, right: number, top = 0, bottom = 900): DOMRect {
  return {
    x: left, y: top, width: right - left, height: bottom - top, top, right, bottom, left,
    toJSON: () => ({}),
  }
}

/** Records every observer so a case can fire the measurement after mounting. */
const observers: ResizeObserverCallback[] = []
class ResizeObserverStub {
  constructor(callback: ResizeObserverCallback) { observers.push(callback) }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** Render the rail in its chat frame inside the scrollport it measures against. */
function mountRail(panel?: 'docked' | 'overlay'): ReturnType<typeof render> {
  return render(
    <div data-conversation-scroll="">
      <div data-chat-frame="">
        <div data-chat-flow="">
          <div data-chat-flow-kind="assistant-step" />
        </div>
        <div data-chat-aside="">
          {panel !== undefined && <aside data-session-panel={panel} />}
        </div>
        <TurnNavigator items={[item(1, 'first', true), item(2, 'second', true)]}
          activeTurn={2} busyTurn={null} onNavigate={vi.fn()} t={t} />
      </div>
    </div>,
  )
}

/** The scrollport, the chat frame, the message column, and optional Session panel. */
function railParts(view: ReturnType<typeof render>): {
  scroller: HTMLElement
  frame: HTMLElement
  column: HTMLElement
  panel: HTMLElement | null
} {
  const scroller = view.container.firstElementChild as HTMLElement
  const frame = scroller.firstElementChild as HTMLElement
  const column = frame.querySelector('[data-chat-flow]') as HTMLElement
  const panel = frame.querySelector('[data-session-panel]') as HTMLElement | null
  return { scroller, frame, column, panel }
}

describe('TurnNavigator', () => {
  it('stays absent until a session has two turns', () => {
    const view = render(
      <TurnNavigator items={[item(1, 'only', true)]} activeTurn={1} busyTurn={null} onNavigate={vi.fn()} t={t} />,
    )
    expect(view.queryByRole('navigation')).toBeNull()
  })

  it('stands one readable row per turn and navigates from the row itself', () => {
    const items = [item(1, 'first prompt', false), item(2, '', true)]
    const onNavigate = vi.fn()
    const view = render(
      <TurnNavigator items={items} activeTurn={2} busyTurn={1} onNavigate={onNavigate} t={t} />,
    )
    const rows = view.getAllByRole('button')
    expect(rows.map(row => row.textContent)).toEqual(['first prompt', '第 2 轮'])
    expect(rows[0]?.getAttribute('aria-label')).toBe('加载并跳转到第 1 轮')
    expect(rows[0]?.getAttribute('aria-busy')).toBe('true')
    expect(rows[1]?.getAttribute('aria-current')).toBe('true')
    fireEvent.click(rows[0]!)
    expect(onNavigate).toHaveBeenCalledExactlyOnceWith(items[0])
  })

  it('hides when the end margin cannot hold the minimum outline', () => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const view = mountRail()
    const { scroller, column } = railParts(view)
    // 64px end margin: less than the 60px floor plus its 20px gutter.
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(domRect(0, 780))
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(domRect(64, 716))
    act(() => { for (const callback of observers) callback([], undefined as never) })
    expect(view.queryByRole('navigation')).toBeNull()
  })

  it('stays visible at its preferred width while the end margin holds it', () => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const view = mountRail()
    const { scroller, column } = railParts(view)
    // 240px end margin clears 160px + 20px with room to spare.
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(domRect(0, 1360))
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(domRect(240, 1120))
    act(() => { for (const callback of observers) callback([], undefined as never) })
    const nav = view.getByRole('navigation')
    expect(nav.style.getPropertyValue('--turn-outline-width')).toBe('160px')
    expect(nav.style.getPropertyValue('--turn-rail-top-inset')).toBe('')
  })

  it('shrinks into a tight end margin instead of disappearing', () => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const view = mountRail()
    const { scroller, column } = railParts(view)
    // 100px end margin shrinks the rail to 80px (100 - 20) instead of hiding.
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(domRect(0, 1020))
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(domRect(100, 920))
    act(() => { for (const callback of observers) callback([], undefined as never) })
    const nav = view.getByRole('navigation')
    expect(nav.style.getPropertyValue('--turn-outline-width')).toBe('80px')
  })

  it('clears a docked Session panel vertically while keeping full right-margin width', () => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const view = mountRail('docked')
    const { scroller, column, panel } = railParts(view)
    // Docked Session panel owns the top 160px of a 356px right margin.
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(domRect(0, 1400, 80, 980))
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(domRect(164, 1044, 80, 980))
    vi.spyOn(panel!, 'getBoundingClientRect').mockReturnValue(domRect(1092, 1392, 92, 240))
    act(() => { for (const callback of observers) callback([], undefined as never) })
    const nav = view.getByRole('navigation')
    expect(nav.style.getPropertyValue('--turn-outline-width')).toBe('160px')
    expect(nav.style.getPropertyValue('--turn-rail-top-inset')).toBe('160px')
  })

  it('hides when a tall docked Session panel leaves no vertical band below it', () => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const view = mountRail('docked')
    const { scroller, column, panel } = railParts(view)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(domRect(0, 1400, 80, 900))
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(domRect(164, 1044, 80, 900))
    // Panel runs almost down to the composer band (height 820 - 152 = 668; panel bottom offset = 610).
    vi.spyOn(panel!, 'getBoundingClientRect').mockReturnValue(domRect(1092, 1392, 92, 690))
    act(() => { for (const callback of observers) callback([], undefined as never) })
    expect(view.queryByRole('navigation')).toBeNull()
  })

  it('widens when dragging the left-edge handle leftwards and clamps to the margin', () => {
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    const view = mountRail()
    const { scroller, column } = railParts(view)
    // 220px end margin allows up to 200px (220 - 20).
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(domRect(0, 1320))
    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(domRect(220, 1100))
    act(() => { for (const callback of observers) callback([], undefined as never) })
    const nav = view.getByRole('navigation')
    const handle = nav.querySelector('[role="presentation"]') as HTMLElement
    handle.setPointerCapture = vi.fn()
    handle.hasPointerCapture = vi.fn().mockReturnValue(true)
    handle.releasePointerCapture = vi.fn()

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 1148 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 1068 })
    expect(nav.style.getPropertyValue('--turn-outline-width')).toBe('200px')
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 1068 })
    expect(localStorage.getItem('dsh.chat.turnOutlineWidth')).toBe('200')
  })
})
