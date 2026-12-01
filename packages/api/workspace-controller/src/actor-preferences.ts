/**
 * Host-persisted per-actor UI preferences (for example the `template=modellaunch`
 * sidebar "Only mine" filter). Stored under `$DSH_HOME/storages/actor_preferences.json`
 * via `ctx.storageDomain` so one operator's filter choice survives browser reloads
 * and follows them across machines without affecting other operators.
 * @module @deepseek-ai/dsh-api-workspace-controller/src/actor-preferences
 */

import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, type Domain } from '@deepseek-ai/dsh-storage-domain'

/** One actor's persisted sidebar filter preference. */
const actorPreferenceSchema = z.object({
  /** Whether the sidebar shows only Sessions/groups related to this actor. */
  onlyMine: z.boolean(),
}).strict()

/** One actor's persisted sidebar filter preference. */
export type ActorPreference = z.infer<typeof actorPreferenceSchema>

/** Default preference when an actor has not saved one yet: show all. */
export const DEFAULT_ACTOR_PREFERENCE: ActorPreference = { onlyMine: false }

const actorPreferencesStateSchema = z.object({
  byActor: z.record(z.string().min(1).max(64), actorPreferenceSchema),
}).strict()

const initialState: z.infer<typeof actorPreferencesStateSchema> = { byActor: {} }

/** Stored actor-preference domain: one global map keyed by normalized actor prefix. */
export const actorPreferencesDomain = defineDomain({
  name: 'actor_preferences',
  version: 1,
  global: { schema: actorPreferencesStateSchema, initial: initialState },
  tables: {},
})

const ACTOR_MAX_CHARS = 64
const INVALID_ACTOR_CHAR = /[\u0000-\u0008\u000e-\u001f\u007f\s]/u

/** Normalize and validate one actor key; returns undefined when blank or invalid. */
function normalizeActorKey(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const at = trimmed.indexOf('@')
  const prefix = (at === -1 ? trimmed : trimmed.slice(0, at)).trim()
  if (prefix === '' || prefix.length > ACTOR_MAX_CHARS || INVALID_ACTOR_CHAR.test(prefix)) return undefined
  return prefix
}

/** Owns serialized Host reads and writes for per-actor preferences. */
export class ActorPreferencesStore {
  private pending: Promise<Domain<typeof actorPreferencesDomain>> | undefined
  private writes: Promise<void> = Promise.resolve()

  /**
   * @param ctx - Host context carrying the storage facility.
   */
  constructor(private readonly ctx: Context) {
    this.ctx.effect(() => () => {
      const pending = this.pending
      if (pending === undefined) return
      return pending.then(domain => domain.close())
    }, 'workspaceController.actorPreferencesClose')
  }

  /**
   * Read one actor's saved preference, defaulting to `{ onlyMine: false }`.
   * @param actor - raw actor prefix (or email).
   * @returns saved preference or the default.
   */
  async get(actor: string): Promise<ActorPreference> {
    const key = normalizeActorKey(actor)
    if (key === undefined) return DEFAULT_ACTOR_PREFERENCE
    const domain = await this.domain()
    return domain.global.get().byActor[key] ?? DEFAULT_ACTOR_PREFERENCE
  }

  /**
   * Persist one actor's preference on the Host.
   * @param actor - raw actor prefix (or email).
   * @param preference - validated preference to save.
   * @returns stored preference (or default when the actor key is blank/invalid).
   */
  set(actor: string, preference: ActorPreference): Promise<ActorPreference> {
    const key = normalizeActorKey(actor)
    const parsed = actorPreferenceSchema.parse(preference)
    if (key === undefined) return Promise.resolve(DEFAULT_ACTOR_PREFERENCE)
    const run = this.writes.then(async () => {
      const domain = await this.domain()
      const current = domain.global.get().byActor
      const existing = Object.entries(current).find(([actorKey]) => actorKey === key)?.[1]
      if (existing !== undefined && existing.onlyMine === parsed.onlyMine) return existing
      await domain.global.set({ byActor: { ...current, [key]: parsed } })
      return parsed
    })
    this.writes = run.then(() => {}, () => {})
    return run
  }

  private domain(): Promise<Domain<typeof actorPreferencesDomain>> {
    return this.pending ??= this.ctx.storageDomain.open(actorPreferencesDomain)
  }
}
