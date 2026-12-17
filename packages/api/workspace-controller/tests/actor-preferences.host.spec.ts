/** Per-actor sidebar filter preference store backed by storageDomain. */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { ActorPreferencesStore, DEFAULT_ACTOR_PREFERENCE } from '../src/actor-preferences.ts'

const contexts: Context[] = []

afterEach(async () => {
  while (contexts.length > 0) await contexts.pop()!.fiber.dispose()
})

async function harness(backend = new MemoryStorageBackend()) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', backend)
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  return { ctx, backend, store: new ActorPreferencesStore(ctx) }
}

describe('ActorPreferencesStore', () => {
  it('defaults to onlyMine: false and persists per-actor values across restarts', async () => {
    const { ctx, backend, store } = await harness()
    expect(await store.get('liyang.112')).toEqual(DEFAULT_ACTOR_PREFERENCE)

    await store.set('liyang.112@bytedance.com', { onlyMine: true })
    expect(await store.get('liyang.112')).toEqual({ onlyMine: true })
    expect(await store.get('alice')).toEqual({ onlyMine: false })

    await ctx.fiber.dispose()
    const reopened = await harness(backend)
    expect(await reopened.store.get('liyang.112')).toEqual({ onlyMine: true })
    expect(await reopened.store.get('alice')).toEqual({ onlyMine: false })

    await reopened.store.set('liyang.112', { onlyMine: false })
    expect(await reopened.store.get('liyang.112')).toEqual({ onlyMine: false })
  })

  it('returns default without writing for blank or invalid actor names', async () => {
    const { store } = await harness()
    expect(await store.set('   ', { onlyMine: true })).toEqual(DEFAULT_ACTOR_PREFERENCE)
    expect(await store.set('bad user', { onlyMine: true })).toEqual(DEFAULT_ACTOR_PREFERENCE)
    expect(await store.get('bad user')).toEqual(DEFAULT_ACTOR_PREFERENCE)
  })
})
