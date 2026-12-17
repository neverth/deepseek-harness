// @vitest-environment jsdom
/**
 * The board rail over hand-built props: group resolution through the Session
 * tree, the proxied iframe URL, refresh, collapse, and the poll that picks up
 * an agent-written board URL without a page reload.
 */

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { AgentGroupView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import { BoardRail, type BoardRailProps } from '../src/client/AgentGroupBoard.tsx'
import { zh } from '../src/client/locales.ts'
import { hashBoardHtml, readHiddenBoard, storeHiddenBoard } from '../src/client/visibility.ts'

const sid = (value: string): SessionId => value as SessionId
const t = makeTranslate(zh, commonZh)

/** jsdom has no ResizeObserver; the rail only needs the subscription to exist. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => { vi.stubGlobal('ResizeObserver', ResizeObserverStub) })
afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function summary(id: string, parentId?: string): SessionSummary {
  return {
    id: sid(id),
    displayTitle: id,
    updatedAt: 1,
    running: false,
    retainedBy: {},
    blank: false,
    ...parentId === undefined ? {} : { parentId: sid(parentId), origin: 'subagent' as const },
  }
}

function listState(...summaries: SessionSummary[]): SessionListState {
  const byId = {} as SessionListState['byId']
  for (const entry of summaries) byId[entry.id] = entry
  return {
    ids: summaries.map(entry => entry.id),
    byId,
    phase: 'ready',
    projectionsBySession: {},
  }
}

function group(sessionIds: string[], boardUrl?: string): AgentGroupView {
  return {
    id: 'custom:2',
    name: '模型上线测试-1111',
    sessionIds: sessionIds.map(sid),
    ...boardUrl === undefined ? {} : { boardUrl },
  }
}

/** Conversation-row stand-in: the rail host whose parent carries the row width. */
function railRow(width: number): HTMLElement {
  const row = document.createElement('div')
  Object.defineProperty(row, 'clientWidth', { configurable: true, value: width })
  const railHost = document.createElement('div')
  railHost.setAttribute('data-conversation-left-rail', '')
  row.append(railHost)
  document.body.append(row)
  onTestFinished(() => { row.remove() })
  return railHost
}

function rail(
  summaries: SessionSummary[],
  sessionId: string,
  groups: () => Promise<readonly AgentGroupView[]>,
  openFile: BoardRailProps['openFile'] = vi.fn(),
  launch: WorkspaceLaunch = { groupId: undefined, template: undefined },
  setConversationRail: BoardRailProps['setConversationRail'] = vi.fn(),
  container?: HTMLElement,
) {
  const state = listState(...summaries)
  const useSessions: BoardRailProps['useSessions'] = selector => selector(state)
  return render(
    <BoardRail
      sessionId={sid(sessionId)}
      useSessions={useSessions}
      useLaunch={selector => selector(launch)}
      loadGroups={groups}
      openFile={openFile}
      setConversationRail={setConversationRail}
      t={t}
    />,
    { container },
  )
}

describe('BoardRail', () => {
  it('opens the selected board from the template home and switches groups in the resident rail', async () => {
    const launch = createSnapshotStore<WorkspaceLaunch>({ groupId: undefined, template: 'modellaunch' })
    const loadGroups = vi.fn(async () => [
      group(['first'], 'https://boards.example/first'),
      { ...group(['second'], 'https://boards.example/second'), id: 'custom:3' },
    ])
    const props: Omit<BoardRailProps, 'sessionId'> = {
      useLaunch: bindSnapshotSelector(launch),
      useSessions: selector => selector(listState(summary('first'), summary('second'))),
      loadGroups, openFile: vi.fn(), setConversationRail: vi.fn(), t,
    }
    const view = render(<BoardRail {...props} sessionId={sid('first')} />)
    expect(view.container.querySelector('iframe')).toBeNull()
    act(() => { launch.set({ groupId: 'custom:2', template: 'modellaunch' }) })
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    const panel = view.container.firstElementChild
    expect(view.container.querySelector('iframe')?.getAttribute('src')).toBe('agent-group-board?group=custom%3A2&_=0')
    fireEvent.click(view.getByRole('button', { name: t('action.actual') }))
    act(() => { launch.set({ groupId: 'custom:3', template: 'modellaunch' }) })
    view.rerender(<BoardRail {...props} sessionId={sid('second')} />)
    expect(view.container.firstElementChild).toBe(panel)
    expect(view.container.querySelector('iframe')?.getAttribute('src')).toBe('agent-group-board?group=custom%3A3&_=0')
    expect(view.container.querySelector('iframe')?.style.transform).toBe('scale(1)')
    expect(loadGroups).toHaveBeenCalledOnce()
  })

  it('stays out of the templated home, which carries no Session concept', async () => {
    const loadGroups = vi.fn(async () => [group(['session-root'], 'https://boards.example/qa')])
    const view = rail([summary('session-root')], 'session-root', loadGroups, vi.fn(), {
      groupId: undefined,
      template: 'modellaunch',
    })
    await waitFor(() => { expect(view.container.firstChild).toBeNull() })
    expect(loadGroups).not.toHaveBeenCalled()
  })

  it('still shows the board on a templated group link', async () => {
    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'https://boards.example/qa')]),
      vi.fn(),
      { groupId: 'custom:2', template: 'modellaunch' },
    )
    await waitFor(() => {
      const src = view.container.querySelector('iframe')?.getAttribute('src')
      expect(src?.startsWith('agent-group-board?group=custom%3A2')).toBe(true)
    })
  })

  it('renders nothing while the group has no board URL', async () => {
    const view = rail([summary('session-root')], 'session-root', () => Promise.resolve([group(['session-root'])]))
    await waitFor(() => { expect(view.container.firstChild).toBeNull() })
  })

  it('embeds the Host proxy for a group member', async () => {
    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]),
    )
    const frame = await waitFor(() => {
      const element = view.container.querySelector('iframe')
      if (element === null) throw new Error('board iframe not rendered')
      return element
    })
    expect(frame.getAttribute('src')).toBe('agent-group-board?group=custom%3A2&_=0')
    expect(frame.getAttribute('title')).toBe('模型上线测试-1111')
    expect(view.getByText('模型上线测试-1111')).toBeTruthy()
  })

  it('shows the board for a subagent child of a group member', async () => {
    const view = rail(
      [summary('session-root'), summary('session-child', 'session-root')],
      'session-child',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]),
    )
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
  })

  it('reloads the iframe on refresh and collapses to an expand control', async () => {
    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]),
    )
    const frame = await waitFor(() => {
      const element = view.container.querySelector('iframe')
      if (element === null) throw new Error('board iframe not rendered')
      return element
    })

    fireEvent.click(view.getByRole('button', { name: '刷新' }))
    expect(frame.getAttribute('src')).toBe('agent-group-board?group=custom%3A2&_=1')

    fireEvent.click(view.getByRole('button', { name: '收起' }))
    expect(view.container.querySelector('iframe')).toBeNull()

    fireEvent.click(view.getByRole('button', { name: '展开看板' }))
    expect(view.container.querySelector('iframe')?.getAttribute('src'))
      .toBe('agent-group-board?group=custom%3A2&_=1')
  })

  it('reports its column only while expanded, so the right panel overlays instead of squeezing it', async () => {
    const setConversationRail = vi.fn()
    const host = railRow(1600)
    let measuredWidth = 720.5
    vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => new DOMRect(280, 0, measuredWidth, 900))
    const resizeCallbacks: ResizeObserverCallback[] = []
    const disconnect = vi.fn()
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback) }
      observe(): void {}
      disconnect = disconnect
    })
    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]),
      vi.fn(),
      { groupId: undefined, template: undefined },
      setConversationRail,
      host,
    )
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    expect(setConversationRail).toHaveBeenLastCalledWith(720.5)
    measuredWidth = 820.5
    act(() => {
      for (const callback of resizeCallbacks) callback([], new ResizeObserverStub())
    })
    expect(setConversationRail).toHaveBeenLastCalledWith(820.5)

    fireEvent.click(view.getByRole('button', { name: '收起' }))
    expect(setConversationRail).toHaveBeenLastCalledWith(0)
    expect(disconnect).toHaveBeenCalled()

    fireEvent.click(view.getByRole('button', { name: '展开看板' }))
    expect(setConversationRail).toHaveBeenLastCalledWith(820.5)
    view.unmount()
    expect(setConversationRail).toHaveBeenLastCalledWith(0)
  })

  it('minimizes when the conversation column cannot keep the chat floor', async () => {
    const host = railRow(959)
    const useSessions: BoardRailProps['useSessions'] = selector => selector(listState(summary('session-root')))
    const view = render(
      <BoardRail
        sessionId={sid('session-root')}
        useSessions={useSessions}
        useLaunch={selector => selector({ groupId: undefined, template: undefined })}
        loadGroups={() => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')])}
        openFile={vi.fn()}
        setConversationRail={vi.fn()}
        t={t}
      />,
      { container: host },
    )

    // 959 - 720 leaves less than the 240px chat floor.
    await waitFor(() => { expect(view.getByRole('button', { name: '展开看板' })).toBeTruthy() })
    expect(view.container.querySelector('iframe')).toBeNull()

    // An explicit expand wins until the column widens and narrows again.
    fireEvent.click(view.getByRole('button', { name: '展开看板' }))
    expect(view.container.querySelector('iframe')?.getAttribute('src'))
      .toBe('agent-group-board?group=custom%3A2&_=0')
  })

  it.each([960, 999, 1600])('keeps the board visible in a %ipx conversation column', async (columnWidth) => {
    const host = railRow(columnWidth)
    const useSessions: BoardRailProps['useSessions'] = selector => selector(listState(summary('session-root')))
    const view = render(
      <BoardRail
        sessionId={sid('session-root')}
        useSessions={useSessions}
        useLaunch={selector => selector({ groupId: undefined, template: undefined })}
        loadGroups={() => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')])}
        openFile={vi.fn()}
        setConversationRail={vi.fn()}
        t={t}
      />,
      { container: host },
    )

    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    expect(view.queryByRole('button', { name: '展开看板' })).toBeNull()
  })

  it('opens a board file only for the sandboxed board iframe', async () => {
    const openFile = vi.fn()
    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]),
      openFile,
    )
    const frame = await waitFor(() => {
      const element = view.container.querySelector('iframe')
      if (element === null) throw new Error('board iframe not rendered')
      return element
    })
    Object.defineProperty(frame, 'contentWindow', { configurable: true, value: window })

    fireEvent(window, new MessageEvent('message', {
      data: { type: 'dsh:open-file', path: '.tmp/qa-run/report/qa-report.md', line: 24 },
      origin: 'null',
      source: window,
    }))
    expect(openFile).toHaveBeenCalledWith(sid('session-root'), {
      path: '.tmp/qa-run/report/qa-report.md',
      line: 24,
    })

    openFile.mockClear()
    fireEvent(window, new MessageEvent('message', {
      data: { type: 'dsh:open-file', path: '.tmp/qa-run/report/qa-report.md' },
      origin: 'http://10.37.242.122:3080',
      source: window,
    }))
    expect(openFile).not.toHaveBeenCalled()
  })

  it('ignores a message from any window other than the board iframe', async () => {
    const openFile = vi.fn()
    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]),
      openFile,
    )
    const frame = await waitFor(() => {
      const element = view.container.querySelector('iframe')
      if (element === null) throw new Error('board iframe not rendered')
      return element
    })
    Object.defineProperty(frame, 'contentWindow', { configurable: true, value: {} })

    fireEvent(window, new MessageEvent('message', {
      data: { type: 'dsh:open-file', path: '.tmp/qa-run/report/qa-report.md' },
      origin: 'null',
      source: window,
    }))
    expect(openFile).not.toHaveBeenCalled()
  })

  it('picks up a board URL written after the rail first loaded', async () => {
    let groups: readonly AgentGroupView[] = [group(['session-root'])]
    let reads = 0
    const intervals = vi.spyOn(globalThis, 'setInterval')
    const view = rail([summary('session-root')], 'session-root', () => {
      reads += 1
      return Promise.resolve(groups)
    })
    await waitFor(() => { expect(reads).toBe(1) })
    expect(view.container.querySelector('iframe')).toBeNull()

    groups = [group(['session-root'], 'http://127.0.0.1:8765/t/qa-1')]
    const tick = intervals.mock.calls.find(call => call[1] === 5_000)?.[0]
    if (typeof tick !== 'function') throw new Error('the rail registered no polling interval')
    await act(async () => {
      tick()
      await Promise.resolve()
    })

    const firstFrame = await waitFor(() => {
      const element = view.container.querySelector('iframe')
      if (element === null) throw new Error('board iframe not rendered')
      return element
    })

    groups = [group(['session-root'], 'http://127.0.0.1:8765/t/qa-2')]
    await act(async () => {
      tick()
      await Promise.resolve()
    })

    // The route source changes with the URL, so the iframe remounts to show it.
    await waitFor(() => {
      const next = view.container.querySelector('iframe')
      expect(next).not.toBeNull()
      expect(next).not.toBe(firstFrame)
    })
  })

  it('persists hidden state across remounts and auto-expands only when board content updates', async () => {
    let html = '<html><body>stage 10/13</body></html>'
    const fetchMock = vi.fn(async () => new Response(html, { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const intervals = vi.spyOn(globalThis, 'setInterval')

    const first = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8766/run/r6')]),
    )
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(first.container.querySelector('iframe')).not.toBeNull() })

    fireEvent.click(first.getByRole('button', { name: '收起' }))
    expect(first.container.querySelector('iframe')).toBeNull()
    expect(readHiddenBoard('custom:2')).toEqual({
      boardUrl: 'http://127.0.0.1:8766/run/r6',
      contentHash: hashBoardHtml(html),
    })
    first.unmount()

    // Remounting with identical content keeps the board hidden without flashing the iframe.
    const second = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8766/run/r6')]),
    )
    await waitFor(() => { expect(second.getByRole('button', { name: '展开看板' })).toBeTruthy() })
    await waitFor(() => { expect(fetchMock).toHaveBeenCalledTimes(2) })
    expect(second.container.querySelector('iframe')).toBeNull()

    // A poll while the tab is hidden does not fetch; once visible and updated, it expands.
    const poll = intervals.mock.calls.filter(call => call[1] === 10_000).at(-1)?.[0]
    if (typeof poll !== 'function') throw new Error('the rail registered no board poll')
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    await act(async () => {
      poll()
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    html = '<html><body>stage 11/13</body></html>'
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    await waitFor(() => { expect(second.container.querySelector('iframe')).not.toBeNull() })
    expect(readHiddenBoard('custom:2')).toBeUndefined()
    expect(second.container.querySelector('iframe')?.getAttribute('src'))
      .toBe('agent-group-board?group=custom%3A2&_=1')
  })

  it('backfills the hidden baseline when collapsed before the first fetch finishes', async () => {
    let resolveFirst!: (response: Response) => void
    let call = 0
    vi.stubGlobal('fetch', vi.fn(() => {
      call += 1
      if (call === 1) return new Promise<Response>((resolve) => { resolveFirst = resolve })
      return Promise.resolve(new Response('<html><body>v2</body></html>', { status: 200 }))
    }))
    const intervals = vi.spyOn(globalThis, 'setInterval')

    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8766/run/r6')]),
    )
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })

    fireEvent.click(view.getByRole('button', { name: '收起' }))
    expect(readHiddenBoard('custom:2')).toEqual({ boardUrl: 'http://127.0.0.1:8766/run/r6' })

    await act(async () => {
      resolveFirst(new Response('<html><body>v1</body></html>', { status: 200 }))
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(readHiddenBoard('custom:2')).toEqual({
        boardUrl: 'http://127.0.0.1:8766/run/r6',
        contentHash: hashBoardHtml('<html><body>v1</body></html>'),
      })
    })
    expect(view.container.querySelector('iframe')).toBeNull()

    const poll = intervals.mock.calls.find(entry => entry[1] === 10_000)?.[0]
    if (typeof poll !== 'function') throw new Error('the rail registered no board poll')
    await act(async () => {
      poll()
      await Promise.resolve()
    })
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
  })

  it('auto-expands when the group board URL changes and isolates hidden state per group', async () => {
    storeHiddenBoard('custom:2', {
      boardUrl: 'http://127.0.0.1:8766/run/old',
      contentHash: hashBoardHtml('<html>old</html>'),
    })
    storeHiddenBoard('custom:3', {
      boardUrl: 'http://127.0.0.1:8766/run/other',
      contentHash: hashBoardHtml('<html>other</html>'),
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>other</html>', { status: 200 })))

    const loadGroups = vi.fn(async () => [
      group(['first'], 'http://127.0.0.1:8766/run/new'),
      { ...group(['second'], 'http://127.0.0.1:8766/run/other'), id: 'custom:3' },
    ])
    const props: Omit<BoardRailProps, 'sessionId'> = {
      useLaunch: selector => selector({ groupId: undefined, template: undefined }),
      useSessions: selector => selector(listState(summary('first'), summary('second'))),
      loadGroups, openFile: vi.fn(), setConversationRail: vi.fn(), t,
    }
    // custom:2 URL changed from old -> new, so it expands immediately and clears storage.
    const view = render(<BoardRail {...props} sessionId={sid('first')} />)
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull() })
    expect(readHiddenBoard('custom:2')).toBeUndefined()

    // Switching to custom:3 respects its own persisted hidden state.
    view.rerender(<BoardRail {...props} sessionId={sid('second')} />)
    await waitFor(() => { expect(view.getByRole('button', { name: '展开看板' })).toBeTruthy() })
    expect(view.container.querySelector('iframe')).toBeNull()
  })

  it('auto-refreshes an expanded board when content changes and never persists narrow-column collapse', async () => {
    let html = '<html><body>v1</body></html>'
    vi.stubGlobal('fetch', vi.fn(async () => new Response(html, { status: 200 })))
    const intervals = vi.spyOn(globalThis, 'setInterval')

    const view = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8766/run/r6')]),
    )
    const frame = await waitFor(() => {
      const element = view.container.querySelector('iframe')
      if (element === null) throw new Error('board iframe not rendered')
      return element
    })
    expect(frame.getAttribute('src')).toBe('agent-group-board?group=custom%3A2&_=0')

    const poll = intervals.mock.calls.find(entry => entry[1] === 10_000)?.[0]
    if (typeof poll !== 'function') throw new Error('the rail registered no board poll')
    html = '<html><body>v2</body></html>'
    await act(async () => {
      poll()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(view.container.querySelector('iframe')?.getAttribute('src'))
        .toBe('agent-group-board?group=custom%3A2&_=1')
    })
    view.unmount()

    // Narrow-column auto-collapse must not write a user hidden record.
    const host = railRow(959)
    const narrow = rail(
      [summary('session-root')],
      'session-root',
      () => Promise.resolve([group(['session-root'], 'http://127.0.0.1:8766/run/r6')]),
      vi.fn(),
      { groupId: undefined, template: undefined },
      vi.fn(),
      host,
    )
    await waitFor(() => { expect(narrow.getByRole('button', { name: '展开看板' })).toBeTruthy() })
    expect(readHiddenBoard('custom:2')).toBeUndefined()
  })
})
