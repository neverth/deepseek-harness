import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  fileParamFromResourceAddress,
  resourceAddressFromFileParam,
} from '../src/client/file-url-sync.ts'

describe('right-sidebar file URL conversion', () => {
  const sid = SessionId('session-1')

  it('relativizes workspace files and preserves external absolute paths', () => {
    expect(fileParamFromResourceAddress(
      'dsh-resource://file/session/session-1//data/repo/docs/report%201.md',
      '/data/repo',
    )).toBe('docs/report 1.md')

    expect(fileParamFromResourceAddress(
      'dsh-resource://file/session/session-1//tmp/shared/summary.md',
      '/data/repo',
    )).toBe('/tmp/shared/summary.md')

    expect(fileParamFromResourceAddress(
      'dsh-resource://file/absolute/tmp/shared/a.log',
      '/data/repo',
    )).toBe('/tmp/shared/a.log')

    expect(fileParamFromResourceAddress('guide:home', '/data/repo')).toBeNull()
    expect(fileParamFromResourceAddress(undefined, '/data/repo')).toBeNull()
  })

  it('round-trips relative and absolute file params back to session file resource addresses', () => {
    const relativeAddress = resourceAddressFromFileParam(sid, '/data/repo', 'docs/report 1.md')
    expect(relativeAddress).toBe('dsh-resource://file/session/session-1//data/repo/docs/report%201.md')
    expect(fileParamFromResourceAddress(relativeAddress, '/data/repo')).toBe('docs/report 1.md')

    const absoluteAddress = resourceAddressFromFileParam(sid, '/data/repo', '/tmp/shared/summary.md')
    expect(absoluteAddress).toBe('dsh-resource://file/session/session-1//tmp/shared/summary.md')
    expect(fileParamFromResourceAddress(absoluteAddress, '/data/repo')).toBe('/tmp/shared/summary.md')
  })
})
