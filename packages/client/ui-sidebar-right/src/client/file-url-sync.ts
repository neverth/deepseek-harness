/**
 * Pure conversion helpers between `dsh-resource://file/…` tab addresses and the
 * shareable `file=` URL query parameter.
 * @module @deepseek-ai/dsh-client-ui-sidebar-right/client/file-url-sync
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

const FILE_PREFIX = 'dsh-resource://file/'

function isWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[/\\]/u.test(value) || value.startsWith('\\\\')
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || isWindowsPath(value)
}

function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(/%3A/gi, ':')
}

function encodePath(path: string): string {
  return path.split('/').map(encodeSegment).join('/')
}

function decodePathSegments(raw: string): string | undefined {
  try {
    return raw.split('/').map(segment => decodeURIComponent(segment)).join('/')
  } catch (_error: unknown) {
    return undefined
  }
}

/**
 * Convert a right-sidebar tab's `contentId` into a concise `file=` query value.
 * Non-file resources return `null`. Paths inside `cwd` are relativized for shorter URLs.
 * @param address - active visible tab's `contentId`, or undefined.
 * @param cwd - active Session's workspace root when known.
 * @returns normalized file path for the URL, or `null` when not a file tab.
 */
export function fileParamFromResourceAddress(
  address: string | undefined,
  cwd: string | undefined,
): string | null {
  if (address === undefined || !address.startsWith(FILE_PREFIX)) return null
  const stripped = address.slice(FILE_PREFIX.length).split(/[?#]/u, 1)[0] ?? ''
  let path: string | undefined
  if (stripped.startsWith('session/')) {
    const rest = stripped.slice('session/'.length)
    const slash = rest.indexOf('/')
    if (slash === -1) return null
    path = decodePathSegments(rest.slice(slash + 1))
  } else if (stripped.startsWith('absolute/')) {
    const decoded = decodePathSegments(stripped.slice('absolute/'.length))
    if (decoded === undefined || decoded === '') return null
    path = decoded.startsWith('/') || /^[A-Za-z]:\//u.test(decoded) ? decoded : `/${decoded}`
  }
  if (path === undefined || path === '') return null
  if (cwd !== undefined && cwd !== '') {
    const root = cwd.replace(/[/\\]+$/u, '')
    if (root !== '' && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`))) {
      const rel = path.slice(root.length + 1)
      if (rel !== '') return rel
    }
  }
  return path
}

/**
 * Build a `dsh-resource://file/session/<id>/<path>` address from a URL `file=` value.
 * Relative paths resolve against the Session's `cwd` when known.
 * @param sessionId - active Session id.
 * @param cwd - Session workspace root when known.
 * @param fileParam - decoded `file=` parameter from the URL.
 * @returns resource address accepted by `sidebarRight.openResource`.
 */
export function resourceAddressFromFileParam(
  sessionId: SessionId,
  cwd: string | undefined,
  fileParam: string,
): string {
  const normalized = fileParam.replace(/\\/gu, '/')
  let resolved = normalized
  if (!isAbsolutePath(normalized) && cwd !== undefined && cwd !== '') {
    const base = cwd.replace(/[/\\]+$/u, '')
    const rel = normalized.replace(/^(?:\.\/)+/u, '')
    resolved = `${base}/${rel}`
  } else if (!isAbsolutePath(normalized)) {
    resolved = normalized.replace(/^(?:\.\/)+/u, '')
  }
  return `${FILE_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(resolved)}`
}
