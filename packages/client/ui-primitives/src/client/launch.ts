/**
 * Page-URL launch options shared by the client surfaces a group link drives.
 * A page may carry `group=<hand-made group id>`, `template=modellaunch`,
 * `session=<session id>`, `seq=<chat event seq>`, and `file=<preview path>`;
 * client navigation keeps these query parameters and an enclosing MLT parent
 * frame synchronized via `replaceState` and `postMessage`.
 * @module
 */

/** UI templates a group launch may select. */
export type WorkspaceLaunchTemplate = 'modellaunch'

/** Message type posted to an enclosing parent frame (MLT) when URL location state changes. */
export const LAUNCH_LOCATION_MESSAGE_TYPE = 'dsh:location-change'

/** Legacy message type retained when the active group changes so older MLT hosts stay compatible. */
export const LAUNCH_GROUP_MESSAGE_TYPE = 'dsh:group-change'

const MAX_FILE_PARAM_LENGTH = 4096
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u

/** Current launch options for this page. */
export interface WorkspaceLaunch {
  /** Hand-made group named by `group=`; absent on ordinary pages. */
  readonly groupId: string | undefined
  /** Template named by `template=`; its home page may omit the group. */
  readonly template: WorkspaceLaunchTemplate | undefined
  /** Session id named by `session=` in the page URL. */
  readonly sessionId?: string | undefined
  /** Non-negative chat event seq anchor named by `seq=` in the page URL. */
  readonly seq?: number | undefined
  /** Previewed file path named by `file=` in the page URL. */
  readonly file?: string | undefined
}

/** Partial update applied to the page URL query string and echoed to an enclosing parent frame. */
export interface LaunchUrlPatch {
  /** Set or clear `group=`. Omission preserves the existing value. */
  readonly groupId?: string | null | undefined
  /** Set or clear `session=`. Omission preserves the existing value. */
  readonly sessionId?: string | null | undefined
  /** Set or clear `seq=`. Omission preserves the existing value. */
  readonly seq?: number | null | undefined
  /** Set or clear `file=`. Omission preserves the existing value. */
  readonly file?: string | null | undefined
}

/** Launch options of an ordinary page. */
export const NO_WORKSPACE_LAUNCH: WorkspaceLaunch = { groupId: undefined, template: undefined }

/** Recognized template names; any other value leaves the page untemplated. */
const TEMPLATES: readonly WorkspaceLaunchTemplate[] = ['modellaunch']

function parseSeqParam(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

function parseFileParam(raw: string | null): string | undefined {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_FILE_PARAM_LENGTH || CONTROL_CHAR_PATTERN.test(trimmed)) {
    return undefined
  }
  return trimmed
}

/**
 * Read the launch options from a query string.
 * @param search - `location.search`, with or without its leading `?`.
 * @returns the named group, recognized template, and optional session / seq / file deep-link fields.
 */
export function readWorkspaceLaunch(search: string): WorkspaceLaunch {
  const params = new URLSearchParams(search)
  const rawGroup = params.get('group')?.trim()
  const groupId = rawGroup === undefined || rawGroup === '' ? undefined : rawGroup
  const requested = params.get('template')
  const template = TEMPLATES.find(candidate => candidate === requested)
  const rawSession = params.get('session')?.trim()
  const sessionId = rawSession === undefined || rawSession === '' || CONTROL_CHAR_PATTERN.test(rawSession)
    ? undefined
    : rawSession
  const seq = parseSeqParam(params.get('seq'))
  const file = parseFileParam(params.get('file'))
  if (groupId === undefined && template === undefined
    && sessionId === undefined && seq === undefined && file === undefined) {
    return NO_WORKSPACE_LAUNCH
  }
  return {
    groupId,
    template,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(seq === undefined ? {} : { seq }),
    ...(file === undefined ? {} : { file }),
  }
}

/**
 * Merge a partial location update into the page URL without adding a history
 * entry, and notify an enclosing parent frame (such as MLT) so its outer URL
 * stays shareable.
 * @param patch - parameters to set or clear (`null` deletes, omitted keys are kept).
 */
export function syncLaunchUrl(patch: LaunchUrlPatch): void {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  const beforeHref = `${url.pathname}${url.search}${url.hash}`
  const prevGroupId = url.searchParams.get('group') ?? null

  if ('groupId' in patch) {
    const next = patch.groupId?.trim() ?? ''
    if (next === '') url.searchParams.delete('group')
    else url.searchParams.set('group', next)
  }
  if ('sessionId' in patch) {
    const next = patch.sessionId?.trim() ?? ''
    if (next === '' || CONTROL_CHAR_PATTERN.test(next)) url.searchParams.delete('session')
    else url.searchParams.set('session', next)
  }
  if ('seq' in patch) {
    const next = patch.seq
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 0) url.searchParams.delete('seq')
    else url.searchParams.set('seq', String(next))
  }
  if ('file' in patch) {
    const next = parseFileParam(patch.file ?? null)
    if (next === undefined) url.searchParams.delete('file')
    else url.searchParams.set('file', next)
  }

  const nextHref = `${url.pathname}${url.search}${url.hash}`
  if (nextHref === beforeHref) return
  window.history.replaceState(window.history.state, '', nextHref)

  if (window.self !== window.top) {
    const current = readWorkspaceLaunch(url.search)
    const payload = {
      groupId: current.groupId ?? null,
      sessionId: current.sessionId ?? null,
      seq: current.seq ?? null,
      file: current.file ?? null,
    }
    try {
      window.parent.postMessage({ type: LAUNCH_LOCATION_MESSAGE_TYPE, ...payload }, '*')
      if ('groupId' in patch || payload.groupId !== prevGroupId) {
        window.parent.postMessage({ type: LAUNCH_GROUP_MESSAGE_TYPE, ...payload }, '*')
      }
    } catch (_error: unknown) {
      // Parent frame may be unreachable; this frame's own URL already reflects the location.
    }
  }
}

/**
 * Whether the page URL selects the model-launch template.
 * @param search - `location.search`, with or without its leading `?`.
 * @returns true when `template=modellaunch` is present.
 */
export function usesModelLaunchTemplate(search: string): boolean {
  return readWorkspaceLaunch(search).template === 'modellaunch'
}
