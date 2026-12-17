// @vitest-environment jsdom
/**
 * Browser-local identity helper for `template=modellaunch`: validation,
 * normalization, localStorage persistence, cross-tab sync, and trusted parent
 * postMessage handoff without exposing identity in URLs.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MODEL_LAUNCH_ACTOR_STORAGE_KEY,
  createModelLaunchActorSource,
  isTrustedActorOrigin,
  normalizeModelLaunchActor,
  readModelLaunchActor,
  validateModelLaunchActor,
  writeModelLaunchActor,
} from '../src/client/actor.ts'

afterEach(() => {
  window.localStorage.clear()
  window.history.replaceState({}, '', '/')
})

describe('modellaunch actor storage helper', () => {
  it('validates and normalizes email prefixes while stripping domains', () => {
    expect(validateModelLaunchActor('')).toEqual({ ok: true, value: undefined })
    expect(validateModelLaunchActor('   ')).toEqual({ ok: true, value: undefined })
    expect(validateModelLaunchActor(' liyang.112@bytedance.com ')).toEqual({ ok: true, value: 'liyang.112' })
    expect(validateModelLaunchActor('liyang.112')).toEqual({ ok: true, value: 'liyang.112' })
    expect(validateModelLaunchActor('bad user')).toEqual({ ok: false, reason: 'invalid' })
    expect(validateModelLaunchActor('a'.repeat(65))).toEqual({ ok: false, reason: 'tooLong' })
    expect(normalizeModelLaunchActor('alice@bytedance.com')).toBe('alice')
    expect(normalizeModelLaunchActor('bad user')).toBeUndefined()
  })

  it('persists, clears, and notifies same-tab and cross-tab subscribers', () => {
    const source = createModelLaunchActorSource()
    const listener = vi.fn()
    const unsubscribe = source.subscribe(listener)

    expect(source.getSnapshot()).toBeUndefined()
    expect(source.set('liyang.112@bytedance.com')).toBe('liyang.112')
    expect(source.getSnapshot()).toBe('liyang.112')
    expect(readModelLaunchActor()).toBe('liyang.112')
    expect(listener).toHaveBeenCalledTimes(1)

    writeModelLaunchActor('bob')
    expect(source.getSnapshot()).toBe('bob')
    expect(listener).toHaveBeenCalledTimes(2)

    window.localStorage.setItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY, 'carol')
    window.dispatchEvent(new StorageEvent('storage', { key: MODEL_LAUNCH_ACTOR_STORAGE_KEY }))
    expect(source.getSnapshot()).toBe('carol')
    expect(listener).toHaveBeenCalledTimes(3)

    expect(source.set('')).toBeUndefined()
    expect(readModelLaunchActor()).toBeUndefined()
    expect(window.localStorage.getItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY)).toBeNull()

    unsubscribe()
    source.dispose()
  })

  it('accepts actor handoff only from trusted postMessage origins and ignores URL query params', () => {
    expect(isTrustedActorOrigin('https://mlt.gf.bytedance.net')).toBe(true)
    expect(isTrustedActorOrigin('http://localhost:5173')).toBe(true)
    expect(isTrustedActorOrigin('https://evil.example.com')).toBe(false)

    // URL query parameters are no longer adopted so copied links cannot spoof identity.
    window.history.replaceState({}, '', '/api/v1/dsh/?template=modellaunch&actor=spoofed')
    const source = createModelLaunchActorSource()
    const listener = vi.fn()
    source.subscribe(listener)
    expect(source.getSnapshot()).toBeUndefined()

    // Untrusted origin message is ignored.
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://evil.example.com',
      data: { type: 'mlt:actor', actor: 'attacker' },
    }))
    expect(source.getSnapshot()).toBeUndefined()

    // Trusted MLT origin message updates storage and notifies subscribers.
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'https://mlt.gf.bytedance.net',
      data: { type: 'mlt:actor', actor: 'liyang.112@bytedance.com' },
    }))
    expect(source.getSnapshot()).toBe('liyang.112')
    expect(readModelLaunchActor()).toBe('liyang.112')
    expect(listener).toHaveBeenCalledTimes(1)

    source.dispose()
  })
})
