// @vitest-environment jsdom
/**
 * Browser-local identity helper for `template=modellaunch`: validation,
 * normalization, localStorage persistence, and cross-tab sync.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MODEL_LAUNCH_ACTOR_STORAGE_KEY,
  adoptModelLaunchActorFromUrl,
  createModelLaunchActorSource,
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

    // External same-tab write updates subscribed sources.
    writeModelLaunchActor('bob')
    expect(source.getSnapshot()).toBe('bob')
    expect(listener).toHaveBeenCalledTimes(2)

    // Cross-tab storage event updates subscribed sources.
    window.localStorage.setItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY, 'carol')
    window.dispatchEvent(new StorageEvent('storage', { key: MODEL_LAUNCH_ACTOR_STORAGE_KEY }))
    expect(source.getSnapshot()).toBe('carol')
    expect(listener).toHaveBeenCalledTimes(3)

    // Clearing removes the key.
    expect(source.set('')).toBeUndefined()
    expect(readModelLaunchActor()).toBeUndefined()
    expect(window.localStorage.getItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY)).toBeNull()

    unsubscribe()
    source.dispose()
  })

  it('adopts actor/email query parameters on template=modellaunch and strips them from the URL', () => {
    // Ordinary pages ignore actor query parameters.
    window.history.replaceState({}, '', '/?actor=ignored')
    expect(adoptModelLaunchActorFromUrl()).toBeUndefined()
    expect(readModelLaunchActor()).toBeUndefined()

    // Modellaunch pages adopt and normalize actor/email and keep pathname/group/hash intact.
    window.history.replaceState({}, '', '/api/v1/dsh/?template=modellaunch&group=custom%3A38&actor=liyang.112%40bytedance.com#sec')
    const source = createModelLaunchActorSource()
    expect(source.getSnapshot()).toBe('liyang.112')
    expect(readModelLaunchActor()).toBe('liyang.112')
    expect(window.location.pathname).toBe('/api/v1/dsh/')
    expect(window.location.search).toBe('?template=modellaunch&group=custom%3A38')
    expect(window.location.hash).toBe('#sec')
    source.dispose()
  })
})
