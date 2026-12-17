// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  VISIBILITY_KEY,
  clearHiddenBoard,
  fetchBoardHash,
  hasBoardUpdatedSinceHidden,
  hashBoardHtml,
  readHiddenBoard,
  storeHiddenBoard,
} from '../src/client/visibility.ts'

afterEach(() => {
  window.localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('hashBoardHtml', () => {
  it('produces a deterministic digest that changes with document content', () => {
    const first = hashBoardHtml('<html><body>10/13</body></html>')
    expect(hashBoardHtml('<html><body>10/13</body></html>')).toBe(first)
    expect(hashBoardHtml('<html><body>11/13</body></html>')).not.toBe(first)
    expect(hashBoardHtml('<html><body>10/13 </body></html>')).not.toBe(first)
  })
})

describe('hidden board storage', () => {
  it('persists, isolates, and clears records per group', () => {
    expect(readHiddenBoard('custom:1')).toBeUndefined()

    storeHiddenBoard('custom:1', { boardUrl: 'http://boards/1', contentHash: 'abc' })
    storeHiddenBoard('custom:2', { boardUrl: 'http://boards/2' })
    expect(readHiddenBoard('custom:1')).toEqual({ boardUrl: 'http://boards/1', contentHash: 'abc' })
    expect(readHiddenBoard('custom:2')).toEqual({ boardUrl: 'http://boards/2' })

    clearHiddenBoard('custom:missing')
    clearHiddenBoard('custom:1')
    expect(readHiddenBoard('custom:1')).toBeUndefined()
    expect(readHiddenBoard('custom:2')).toEqual({ boardUrl: 'http://boards/2' })

    clearHiddenBoard('custom:2')
    expect(window.localStorage.getItem(VISIBILITY_KEY)).toBeNull()
  })

  it('ignores corrupt or malformed storage payloads and survives blocked storage', () => {
    window.localStorage.setItem(VISIBILITY_KEY, '{not-json')
    expect(readHiddenBoard('custom:1')).toBeUndefined()

    window.localStorage.setItem(VISIBILITY_KEY, '[]')
    expect(readHiddenBoard('custom:1')).toBeUndefined()

    window.localStorage.setItem(VISIBILITY_KEY, JSON.stringify({
      badType: null,
      badArray: [],
      emptyUrl: { boardUrl: '' },
      badHash: { boardUrl: 'http://boards/1', contentHash: 123 },
      good: { boardUrl: 'http://boards/ok', contentHash: 'h1' },
    }))
    expect(readHiddenBoard('badType')).toBeUndefined()
    expect(readHiddenBoard('badArray')).toBeUndefined()
    expect(readHiddenBoard('emptyUrl')).toBeUndefined()
    expect(readHiddenBoard('badHash')).toBeUndefined()
    expect(readHiddenBoard('good')).toEqual({ boardUrl: 'http://boards/ok', contentHash: 'h1' })

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    expect(readHiddenBoard('good')).toBeUndefined()

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => { storeHiddenBoard('good', { boardUrl: 'http://boards/ok' }) }).not.toThrow()

    vi.restoreAllMocks()
    storeHiddenBoard('only', { boardUrl: 'http://boards/only' })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked') })
    expect(() => { clearHiddenBoard('only') }).not.toThrow()
  })
})

describe('hasBoardUpdatedSinceHidden', () => {
  it('detects URL changes and content hash changes, and waits while hash is unknown', () => {
    expect(hasBoardUpdatedSinceHidden(
      { boardUrl: 'http://boards/1', contentHash: 'h1' },
      'http://boards/2',
      'h1',
    )).toBe(true)
    expect(hasBoardUpdatedSinceHidden(
      { boardUrl: 'http://boards/1', contentHash: 'h1' },
      'http://boards/1',
      'h2',
    )).toBe(true)
    expect(hasBoardUpdatedSinceHidden(
      { boardUrl: 'http://boards/1', contentHash: 'h1' },
      'http://boards/1',
      'h1',
    )).toBe(false)
    expect(hasBoardUpdatedSinceHidden(
      { boardUrl: 'http://boards/1' },
      'http://boards/1',
      'h1',
    )).toBe(false)
  })
})

describe('fetchBoardHash', () => {
  it('hashes 200 HTML bodies and returns undefined on non-OK or failed reads', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>v1</html>', { status: 200 })))
    await expect(fetchBoardHash('agent-group-board?group=custom%3A1')).resolves.toBe(hashBoardHtml('<html>v1</html>'))

    vi.stubGlobal('fetch', vi.fn(async () => new Response('upstream error', { status: 502 })))
    await expect(fetchBoardHash('agent-group-board?group=custom%3A1')).resolves.toBeUndefined()

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down') }))
    await expect(fetchBoardHash('agent-group-board?group=custom%3A1')).resolves.toBeUndefined()

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      text: () => Promise.reject(new Error('aborted')),
    })))
    await expect(fetchBoardHash('agent-group-board?group=custom%3A1')).resolves.toBeUndefined()
  })
})
