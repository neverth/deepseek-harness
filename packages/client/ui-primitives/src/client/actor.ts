/**
 * Browser-local identity helper for the `template=modellaunch` surface.
 * Stores an optional email-prefix label in `localStorage` so messages,
 * sessions, and hand-made groups can record who initiated them before SSO is
 * wired in.
 * @module
 */

import { usesModelLaunchTemplate } from './launch.ts'

/** LocalStorage key retaining the operator's email prefix on modellaunch pages. */
export const MODEL_LAUNCH_ACTOR_STORAGE_KEY = 'dsh.modellaunch.actor'

/** Maximum normalized length accepted for an actor label. */
export const MODEL_LAUNCH_ACTOR_MAX_CHARS = 64

/** Same-tab notification dispatched whenever the stored actor changes. */
const ACTOR_CHANGE_EVENT = 'dsh-modellaunch-actor-change'

/** Rejects ASCII control characters and whitespace inside a normalized actor label. */
const INVALID_ACTOR_CHAR = /[\u0000-\u0008\u000e-\u001f\u007f\s]/u

/** Storage subset read by {@link readModelLaunchActor}. */
export type ActorStorageReader = Pick<Storage, 'getItem'>

/** Storage subset mutated by {@link writeModelLaunchActor}. */
export type ActorStorageWriter = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Outcome of validating raw actor input from a form field. */
export type ActorValidationResult =
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly reason: 'tooLong' | 'invalid' }

/**
 * Validate and normalize one raw actor input. Blank text clears the identity;
 * an optional `@domain` email suffix is stripped so only the prefix remains.
 * @param raw - raw input text from the identity field or storage.
 * @returns validated normalized prefix, `undefined` for blank input, or the failure reason.
 */
export function validateModelLaunchActor(raw: string): ActorValidationResult {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: undefined }
  const at = trimmed.indexOf('@')
  const prefix = (at === -1 ? trimmed : trimmed.slice(0, at)).trim()
  if (prefix === '') return { ok: true, value: undefined }
  if (prefix.length > MODEL_LAUNCH_ACTOR_MAX_CHARS) return { ok: false, reason: 'tooLong' }
  if (INVALID_ACTOR_CHAR.test(prefix)) return { ok: false, reason: 'invalid' }
  return { ok: true, value: prefix }
}

/**
 * Normalize one actor string, returning `undefined` for blank or invalid text.
 * @param raw - candidate actor text.
 * @returns normalized actor prefix, or `undefined`.
 */
export function normalizeModelLaunchActor(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined
  const checked = validateModelLaunchActor(raw)
  return checked.ok ? checked.value : undefined
}

function defaultStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

/**
 * Read the saved actor prefix from `localStorage`.
 * @param storage - optional storage override for tests.
 * @returns normalized actor prefix, or `undefined` when unset or unreadable.
 */
export function readModelLaunchActor(storage: ActorStorageReader | undefined = defaultStorage()): string | undefined {
  if (storage === undefined) return undefined
  try {
    return normalizeModelLaunchActor(storage.getItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY))
  } catch {
    return undefined
  }
}

/**
 * Persist or clear the actor prefix in `localStorage` and notify listeners in
 * this window. Invalid values are rejected without mutating storage.
 * @param raw - new email prefix (or full email), or `undefined`/blank to clear.
 * @param storage - optional storage override for tests.
 * @returns the persisted normalized prefix, or `undefined` when cleared.
 */
export function writeModelLaunchActor(
  raw: string | undefined,
  storage: ActorStorageWriter | undefined = defaultStorage(),
): string | undefined {
  const normalized = raw === undefined ? undefined : normalizeModelLaunchActor(raw)
  if (storage !== undefined) {
    try {
      if (normalized === undefined) storage.removeItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY)
      else storage.setItem(MODEL_LAUNCH_ACTOR_STORAGE_KEY, normalized)
    } catch {
      // Restricted browser storage keeps the current state without crashing the UI.
    }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(ACTOR_CHANGE_EVENT))
  }
  return normalized
}

/**
 * Exact origins permitted to hand off an SSO actor via `window.postMessage`
 * when DSH is embedded inside an iframe. Local dev loopback origins are also
 * accepted for local Vite testing.
 */
const TRUSTED_EXACT_ACTOR_ORIGINS = new Set(['https://mlt.gf.bytedance.net'])

/**
 * Whether a `MessageEvent.origin` is allowed to supply the operator identity.
 * @param origin - `event.origin` from `window.addEventListener('message', ...)`.
 * @returns true for `https://mlt.gf.bytedance.net` and local loopback dev origins.
 */
export function isTrustedActorOrigin(origin: string): boolean {
  if (TRUSTED_EXACT_ACTOR_ORIGINS.has(origin)) return true
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  } catch (_error: unknown) {
    return false
  }
}

/** Observable handle owning live reads and writes of the browser-local actor. */
export interface ModelLaunchActorSource {
  /** Current normalized actor prefix, or `undefined` when unset. */
  getSnapshot(): string | undefined
  /** Subscribe to same-tab and cross-tab actor changes. */
  subscribe(listener: () => void): () => void
  /** Persist or clear the actor prefix and publish the new snapshot. */
  set(raw: string | undefined): string | undefined
  /** Stop listening to browser storage and parent postMessage events. */
  dispose(): void
}

/**
 * Create one observable source synced with `localStorage`, cross-tab storage
 * events, and trusted parent `postMessage` handoffs (`{ type: 'mlt:actor', actor }`)
 * when embedded in an iframe. Callers own its lifecycle and dispose it on teardown.
 * @param storage - optional storage override for tests.
 * @returns observable source backed by {@link MODEL_LAUNCH_ACTOR_STORAGE_KEY}.
 */
export function createModelLaunchActorSource(
  storage: ActorStorageWriter | undefined = defaultStorage(),
): ModelLaunchActorSource {
  let snapshot = readModelLaunchActor(storage)
  const listeners = new Set<() => void>()
  const publish = (next: string | undefined): void => {
    if (next === snapshot) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  const refresh = (): void => {
    publish(readModelLaunchActor(storage))
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== MODEL_LAUNCH_ACTOR_STORAGE_KEY) return
    refresh()
  }
  const onLocal = (): void => { refresh() }
  const onMessage = (event: MessageEvent): void => {
    if (!isTrustedActorOrigin(event.origin)) return
    const data = event.data as { readonly type?: unknown; readonly actor?: unknown } | null
    if (typeof data !== 'object' || data === null || data.type !== 'mlt:actor') return
    if (typeof data.actor !== 'string') return
    const normalized = normalizeModelLaunchActor(data.actor)
    if (normalized === undefined) return
    publish(writeModelLaunchActor(normalized, storage))
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
    window.addEventListener(ACTOR_CHANGE_EVENT, onLocal)
    window.addEventListener('message', onMessage)
    if (window.self !== window.top && usesModelLaunchTemplate(window.location.search)) {
      try {
        window.parent.postMessage({ type: 'dsh:actor-ready' }, '*')
      } catch (_error: unknown) {
        // Parent frame may be unreachable; the mandatory modal remains the fallback.
      }
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (raw) => {
      const next = writeModelLaunchActor(raw, storage)
      publish(next)
      return next
    },
    dispose: () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage)
        window.removeEventListener(ACTOR_CHANGE_EVENT, onLocal)
        window.removeEventListener('message', onMessage)
      }
      listeners.clear()
    },
  }
}
