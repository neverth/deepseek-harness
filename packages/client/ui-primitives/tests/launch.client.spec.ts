// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LAUNCH_GROUP_MESSAGE_TYPE,
  LAUNCH_LOCATION_MESSAGE_TYPE,
  NO_WORKSPACE_LAUNCH,
  readWorkspaceLaunch,
  syncLaunchUrl,
} from '../src/client/launch.ts'

afterEach(() => {
  window.history.replaceState(null, '', '/')
  vi.restoreAllMocks()
})

describe('launch URL state and MLT postMessage sync', () => {
  it('parses group, template, session, seq, and file while rejecting malformed values', () => {
    expect(readWorkspaceLaunch('')).toBe(NO_WORKSPACE_LAUNCH)
    expect(readWorkspaceLaunch('?group=custom:62&template=modellaunch&session=session-1&seq=1032&file=docs%2Freport.md')).toEqual({
      groupId: 'custom:62',
      template: 'modellaunch',
      sessionId: 'session-1',
      seq: 1032,
      file: 'docs/report.md',
    })
    expect(readWorkspaceLaunch('?seq=-1&file=%00bad&session=')).toBe(NO_WORKSPACE_LAUNCH)
    expect(readWorkspaceLaunch('?seq=12.5')).toBe(NO_WORKSPACE_LAUNCH)
  })

  it('merges partial patches via replaceState without dropping unrelated params and notifies an enclosing parent frame', () => {
    window.history.replaceState(null, '', '/?template=modellaunch&group=custom:1')
    const postMessage = vi.fn()
    Object.defineProperty(window, 'top', { configurable: true, value: {} })
    Object.defineProperty(window, 'parent', { configurable: true, value: { postMessage } })
    try {
      syncLaunchUrl({ sessionId: 'session-a', seq: 42 })
      expect(window.location.search).toBe('?template=modellaunch&group=custom%3A1&session=session-a&seq=42')
      expect(postMessage).toHaveBeenCalledTimes(1)
      expect(postMessage).toHaveBeenCalledWith({
        type: LAUNCH_LOCATION_MESSAGE_TYPE,
        groupId: 'custom:1',
        sessionId: 'session-a',
        seq: 42,
        file: null,
      }, '*')

      postMessage.mockClear()
      syncLaunchUrl({ file: 'src/app.ts' })
      expect(readWorkspaceLaunch(window.location.search)).toEqual({
        groupId: 'custom:1',
        template: 'modellaunch',
        sessionId: 'session-a',
        seq: 42,
        file: 'src/app.ts',
      })
      expect(postMessage).toHaveBeenCalledTimes(1)
      expect(postMessage).toHaveBeenCalledWith({
        type: LAUNCH_LOCATION_MESSAGE_TYPE,
        groupId: 'custom:1',
        sessionId: 'session-a',
        seq: 42,
        file: 'src/app.ts',
      }, '*')

      // Updating groupId emits both dsh:location-change and legacy dsh:group-change.
      postMessage.mockClear()
      syncLaunchUrl({ groupId: 'custom:2', sessionId: 'session-b', seq: null, file: null })
      expect(postMessage).toHaveBeenCalledTimes(2)
      expect(postMessage).toHaveBeenNthCalledWith(1, {
        type: LAUNCH_LOCATION_MESSAGE_TYPE,
        groupId: 'custom:2',
        sessionId: 'session-b',
        seq: null,
        file: null,
      }, '*')
      expect(postMessage).toHaveBeenNthCalledWith(2, {
        type: LAUNCH_GROUP_MESSAGE_TYPE,
        groupId: 'custom:2',
        sessionId: 'session-b',
        seq: null,
        file: null,
      }, '*')
    } finally {
      Object.defineProperty(window, 'top', { configurable: true, value: window })
      Object.defineProperty(window, 'parent', { configurable: true, value: window })
    }
  })
})
