/** Per-section row-watermark helpers shared by the workspace and custom-group trees. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionNode } from '../tree.ts'

/** Non-blank Session rows visible in a section while no Session raises its watermark. */
export const SESSION_WATERMARK_BASE = 3
/** Highest watermark that attention-bearing Sessions raise automatically; Show more and search reveals may exceed it. */
const SESSION_WATERMARK_AUTO_MAX = 50

/**
 * Show the blank row, the first `watermark` non-blank rows, and every
 * completion reminder that still needs the user: the row limit never hides one.
 * @param sessions - ordered rows inside one section.
 * @param watermark - current non-blank row ceiling for the section.
 * @param runningOnly - when true, ignore completion/ack reminders when overflowing.
 * @returns the visible rows and how many ordinary rows remain hidden.
 */
export function watermarkRows(sessions: readonly SessionNode[], watermark: number, runningOnly = false): {
  rows: readonly SessionNode[]
  hiddenCount: number
} {
  let count = 0
  let rootVisible = false
  let hiddenCount = 0
  const rows = sessions.filter((session) => {
    if ((session.depth ?? 0) > 0) return rootVisible
    if (session.blank) {
      rootVisible = true
      return true
    }
    count += 1
    rootVisible = count <= watermark || (!runningOnly && (session.completed || session.awaitingAck === true))
    if (!rootVisible) hiddenCount += 1
    return rootVisible
  })
  return { rows, hiddenCount }
}

/**
 * Smallest watermark that covers every non-blank row within the automatic maximum that is running, has a running
 * child, awaits the user, carries a completion reminder, or is current, and the reveal target at any position.
 * @param sessions - ordered rows inside one section.
 * @param current - currently selected Session id, if any.
 * @param revealSessionId - Session id revealed from search, if any.
 * @param runningOnly - when true, only activity and current selection raise the watermark.
 * @returns the minimum required non-blank watermark.
 */
export function requiredWatermark(
  sessions: readonly SessionNode[],
  current: SessionId | undefined,
  revealSessionId: SessionId | undefined,
  runningOnly = false,
): number {
  let index = 0
  let required = 0
  for (const session of sessions) {
    // Nested subagent children travel with their parent; only ordinary
    // Sessions consume watermark slots and raise it.
    if ((session.depth ?? 0) > 0) continue
    if (session.blank) continue
    index += 1
    const attention = index <= SESSION_WATERMARK_AUTO_MAX && (
      session.running || session.runningSubagentCount > 0 || session.id === current
      || (!runningOnly && (session.pendingInteraction !== undefined || session.completed || session.awaitingAck))
    )
    if (attention || session.id === revealSessionId) required = index
  }
  return required
}

/**
 * Raise each listed group's watermark to its requirement; returns `marks` itself when nothing rises.
 * @param marks - stored watermarks per section key.
 * @param required - minimum watermarks required for the current render.
 * @returns updated watermarks map, or `marks` unchanged.
 */
export function raiseWatermarks(
  marks: Readonly<Record<string, number>>,
  required: ReadonlyMap<string, number>,
): Readonly<Record<string, number>> {
  let raised = marks
  for (const [key, watermark] of required) {
    if (watermark > (raised[key] ?? SESSION_WATERMARK_BASE)) raised = { ...raised, [key]: watermark }
  }
  return raised
}
