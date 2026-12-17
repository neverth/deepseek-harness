/**
 * Host-persisted mapping from forked Session id to the operator who triggered
 * the fork. Stored under `$DSH_HOME/storages/session_fork_actors.json` via
 * `ctx.storageDomain` when mounted, falling back to an in-memory map in
 * storage-less unit tests.
 * @module @deepseek-ai/dsh-api-session-controller/src/fork-actors
 */

import { z } from 'zod'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, type Domain } from '@deepseek-ai/dsh-storage-domain'

const forkActorsStateSchema = z.object({
  bySession: z.record(z.string().min(1), z.string().min(1).max(64)),
}).strict()

const initialState: z.infer<typeof forkActorsStateSchema> = { bySession: {} }

/** Stored fork-actor domain: one global map keyed by forked Session id. */
export const forkActorsDomain = defineDomain({
  name: 'session_fork_actors',
  version: 1,
  global: { schema: forkActorsStateSchema, initial: initialState },
  tables: {},
})

/** Owns synchronous reads and serialized durable writes of fork operator labels. */
export class ForkActorsStore {
  private readonly actors = new Map<string, string>()
  private domain: Domain<typeof forkActorsDomain> | undefined
  private writes: Promise<void> = Promise.resolve()

  /** @param ctx - Host context that may provide `storageDomain`. */
  constructor(private readonly ctx: Context) {
    this.ctx.effect(() => () => {
      const domain = this.domain
      this.domain = undefined
      if (domain !== undefined) return domain.close()
    }, 'sessionController.forkActorsClose')
  }

  /**
   * Hydrate persisted fork-actor records before Session projections serve reads.
   * @returns when hydration finishes (no-op when `storageDomain` is absent).
   */
  async initialize(): Promise<void> {
    const storage = this.ctx.get('storageDomain')
    if (storage === undefined) return
    const domain = await storage.open(forkActorsDomain)
    this.domain = domain
    for (const [sessionId, actor] of Object.entries(domain.global.get().bySession)) {
      this.actors.set(sessionId, actor)
    }
  }

  /**
   * Synchronously read the recorded fork operator for one Session.
   * @param sessionId - Session id to query.
   * @returns normalized operator label, or undefined when not recorded.
   */
  get(sessionId: string): string | undefined {
    return this.actors.get(sessionId)
  }

  /**
   * Provisionally record a fork operator in memory before `agents.create` fires
   * initial `session/created` projections.
   * @param sessionId - newly minted child Session id.
   * @param actor - normalized operator label.
   */
  remember(sessionId: SessionId, actor: string): void {
    this.actors.set(sessionId, actor)
  }

  /**
   * Remove a provisional in-memory entry when Session creation fails.
   * @param sessionId - child Session id whose creation aborted.
   */
  forget(sessionId: SessionId): void {
    this.actors.delete(sessionId)
  }

  /**
   * Durably record a fork operator after the child Session has been created.
   * @param sessionId - created child Session id.
   * @param actor - normalized operator label.
   * @returns when the durable write settles.
   */
  persist(sessionId: SessionId, actor: string): Promise<void> {
    this.actors.set(sessionId, actor)
    const domain = this.domain
    if (domain === undefined) return Promise.resolve()
    const run = this.writes.then(async () => {
      const current = domain.global.get().bySession
      if (current[sessionId] === actor) return
      await domain.global.set({ bySession: { ...current, [sessionId]: actor } })
    })
    this.writes = run.then(() => {}, () => {})
    return run
  }
}
