/**
 * Per-group visibility persistence and content fingerprinting for the board
 * rail. When the user hides a group's board, the column records that group's
 * URL and latest HTML digest in `localStorage`. On later visits or background
 * polls, the column stays hidden until either the board URL or the rendered
 * HTML digest changes.
 * @module @deepseek-ai/dsh-client-ui-agent-group-board/client/visibility
 */

/** `localStorage` key storing hidden-board baselines keyed by group id. */
export const VISIBILITY_KEY = 'dsh-agent-group-board-visibility-v1'

/** Stored baseline captured when the user explicitly hid one group's board. */
export interface HiddenBoardRecord {
  /** Group board URL at the moment the user hid the column. */
  readonly boardUrl: string
  /** Digest of the proxied HTML document when hidden, once known. */
  readonly contentHash?: string
}

/**
 * Compute a deterministic content digest for a proxied board HTML document.
 * Uses two independent 32-bit mixing lanes plus document length so it works
 * identically on plain HTTP origins where Web Crypto is unavailable.
 * @param html - complete proxied HTML response text.
 * @returns a compact hex digest string.
 */
export function hashBoardHtml(html: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let index = 0; index < html.length; index += 1) {
    const code = html.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ (code + index), 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}-${html.length.toString(16)}`
}

/**
 * Parse and validate one stored hidden-board record from JSON.
 * @param value - decoded JSON entry.
 * @returns a validated record, or undefined when malformed.
 */
function parseRecord(value: unknown): HiddenBoardRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const entry = value as Record<string, unknown>
  if (typeof entry.boardUrl !== 'string' || entry.boardUrl.length === 0) return undefined
  if (entry.contentHash !== undefined && typeof entry.contentHash !== 'string') return undefined
  return entry.contentHash === undefined
    ? { boardUrl: entry.boardUrl }
    : { boardUrl: entry.boardUrl, contentHash: entry.contentHash }
}

/**
 * Read the full map of hidden-board baselines from `localStorage`.
 * @returns validated records keyed by group id, or an empty object on error.
 */
function readAllHiddenBoards(): Record<string, HiddenBoardRecord> {
  let raw: string | null
  try {
    raw = window.localStorage.getItem(VISIBILITY_KEY)
  } catch {
    // Private mode may block storage; fall back to default expanded boards.
    return {}
  }
  if (raw === null || raw.length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Corrupt storage value is ignored so the board rail remains usable.
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const result: Record<string, HiddenBoardRecord> = {}
  for (const [groupId, value] of Object.entries(parsed)) {
    const record = parseRecord(value)
    if (record !== undefined) result[groupId] = record
  }
  return result
}

/**
 * Persist the map of hidden-board baselines to `localStorage`.
 * @param records - current hidden-board records keyed by group id.
 */
function writeAllHiddenBoards(records: Record<string, HiddenBoardRecord>): void {
  const keys = Object.keys(records)
  if (keys.length === 0) {
    try {
      window.localStorage.removeItem(VISIBILITY_KEY)
    } catch (_storageError) {
      // Private mode may block storage removal; in-memory UI state still works.
    }
    return
  }
  const serialized = JSON.stringify(records)
  try {
    window.localStorage.setItem(VISIBILITY_KEY, serialized)
  } catch (_storageError) {
    // Private mode or storage quota failures keep the in-memory UI state working.
  }
}

/**
 * Read one group's stored hidden-board baseline.
 * @param groupId - custom sidebar group id.
 * @returns the stored hidden baseline, or undefined when the group is expanded.
 */
export function readHiddenBoard(groupId: string): HiddenBoardRecord | undefined {
  return readAllHiddenBoards()[groupId]
}

/**
 * Record that the user explicitly hid one group's board at the given baseline.
 * @param groupId - custom sidebar group id.
 * @param record - board URL and optional HTML digest captured when hiding.
 */
export function storeHiddenBoard(groupId: string, record: HiddenBoardRecord): void {
  const records = readAllHiddenBoards()
  records[groupId] = record
  writeAllHiddenBoards(records)
}

/**
 * Clear a group's hidden-board record when the user expands it or an update arrives.
 * @param groupId - custom sidebar group id.
 */
export function clearHiddenBoard(groupId: string): void {
  const records = readAllHiddenBoards()
  if (!(groupId in records)) return
  const next = Object.fromEntries(Object.entries(records).filter(([id]) => id !== groupId))
  writeAllHiddenBoards(next)
}

/**
 * Whether a newly observed board snapshot differs from the hidden baseline.
 * @param hidden - persisted hidden baseline for the group.
 * @param boardUrl - current board URL from the Host group document.
 * @param contentHash - latest fetched HTML digest for the board.
 * @returns true when the board URL or known HTML digest has changed.
 */
export function hasBoardUpdatedSinceHidden(
  hidden: HiddenBoardRecord,
  boardUrl: string,
  contentHash: string,
): boolean {
  if (hidden.boardUrl !== boardUrl) return true
  return hidden.contentHash !== undefined && hidden.contentHash !== contentHash
}

/**
 * Fetch the Host-proxied board HTML and return its content digest.
 * Non-2xx responses (such as temporary upstream 502 placeholders) and network
 * errors resolve to undefined so transient outages never falsely expand a
 * hidden board.
 * @param boardSrc - document-relative Host board proxy URL.
 * @param signal - optional abort signal cancelled when switching groups or unmounting.
 * @returns the HTML content digest, or undefined when unavailable.
 */
export async function fetchBoardHash(
  boardSrc: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let response: Response
  try {
    response = await fetch(boardSrc, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: signal ?? null,
    })
  } catch {
    // Transient network errors, aborted polls, or relative-URL test environments yield no update.
    return undefined
  }
  if (!response.ok) return undefined
  try {
    return hashBoardHtml(await response.text())
  } catch {
    // Aborted or truncated body reads yield no update.
    return undefined
  }
}
