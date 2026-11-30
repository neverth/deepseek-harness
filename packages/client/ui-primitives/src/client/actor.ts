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
const INVALID_ACTOR_CHAR = /[\u0000-\u001f\u007f\s]/u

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
 * Read an optional `actor` or `email` query parameter on `template=modellaunch`
 * pages, persist it into `localStorage`, and strip those parameters from the
 * URL so reloads or shared links do not carry a stale identity parameter.
 * @param storage - optional storage override for tests.
 * @returns normalized actor adopted from the URL, or `undefined` when absent/invalid.
 */
export function adoptModelLaunchActorFromUrl(
  storage: ActorStorageWriter | undefined = defaultStorage(),
): string | undefined {
  if (typeof window === 'undefined' || !usesModelLaunchTemplate(window.location.search)) return undefined
  const url = new URL(window.location.href)
  const raw = url.searchParams.get('actor') ?? url.searchParams.get('email')
  const hadParam = url.searchParams.has('actor') || url.searchParams.has('email')
  if (!hadParam) return undefined
  const normalized = normalizeModelLaunchActor(raw)
  if (normalized !== undefined) writeModelLaunchActor(normalized, storage)
  url.searchParams.delete('actor')
  url.searchParams.delete('email')
  try {
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  } catch (_error: unknown) {
    // Restricted history contexts keep the adopted identity without throwing.
  }
  return normalized
}

/** Observable handle owning live reads and writes of the browser-local actor. */
export interface ModelLaunchActorSource {
  /** Current normalized actor prefix, or `undefined` when unset. */
  getSnapshot(): string | undefined
  /** Subscribe to same-tab and cross-tab actor changes. */
  subscribe(listener: () => void): () => void
  /** Persist or clear the actor prefix and publish the new snapshot. */
  set(raw: string | undefined): string | undefined
  /** Stop listening to browser storage events. */
  dispose(): void
}

/**
 * Create one observable source synced with `localStorage` and cross-tab storage
 * events. Callers own its lifecycle and dispose it on plugin teardown.
 * @param storage - optional storage override for tests.
 * @returns observable source backed by {@link MODEL_LAUNCH_ACTOR_STORAGE_KEY}.
 */
export function createModelLaunchActorSource(
  storage: ActorStorageWriter | undefined = defaultStorage(),
): ModelLaunchActorSource {
  const adopted = adoptModelLaunchActorFromUrl(storage)
  let snapshot = adopted ?? readModelLaunchActor(storage)
  const listeners = new Set<() => void>()
  const refresh = (): void => {
    const next = readModelLaunchActor(storage)
    if (next === snapshot) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== MODEL_LAUNCH_ACTOR_STORAGE_KEY) return
    refresh()
  }
  const onLocal = (): void => { refresh() }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
    window.addEventListener(ACTOR_CHANGE_EVENT, onLocal)
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (raw) => {
      const next = writeModelLaunchActor(raw, storage)
      if (next !== snapshot) {
        snapshot = next
        for (const listener of listeners) listener()
      }
      return next
    },
    dispose: () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage)
        window.removeEventListener(ACTOR_CHANGE_EVENT, onLocal)
      }
      listeners.clear()
    },
  }
}
