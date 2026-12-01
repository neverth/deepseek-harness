/**
 * Browser desktop notification for a finished Turn.
 *
 * The notification is browser-local: it appears on the machine whose page is
 * open, never on another person's screen. On a shared Host that means the only
 * useful filter is the recorded initiator — a viewer is told about their own
 * Sessions, and someone else's Turn stays quiet.
 *
 * Everything here is pure or dependency-injected so the copy, the permission
 * gate, and the attribution rule can be tested without a desktop or a real
 * `Notification` implementation.
 * @module @deepseek-ai/dsh-client-ui-conversation/client/notifications
 */

/** What the browser exposes for desktop notifications on this page. */
export type TurnNoticePermission = 'granted' | 'denied' | 'default' | 'unsupported'

/** One finished Turn reduced to the facts the notification shows. */
export interface TurnNoticeFacts {
  /** Session whose Turn just ended. */
  readonly sessionId: string
  /** Session title as the list shows it, or undefined for an untitled Session. */
  readonly title: string | undefined
  /** Recorded initiator of the Session, when the Host reported one. */
  readonly initiator: string | undefined
  /** Operator using this browser, when `template=modellaunch` stored one. */
  readonly viewer: string | undefined
  /** Whether this page is visible with that Session in the main view already. */
  readonly watching: boolean
}

/** One notification payload ready for the desktop. */
export interface TurnNotice {
  /** Notification headline. */
  readonly title: string
  /** Notification body. */
  readonly body: string
  /** Session the notification opens when activated. */
  readonly sessionId: string
}

/**
 * Whether a finished Turn should reach this browser's desktop.
 * @param facts - finished-Turn facts for this viewer.
 * @returns false when the operator is already watching that Turn, or when it
 * belongs to another recorded initiator.
 */
export function shouldNotifyTurnFinished(facts: TurnNoticeFacts): boolean {
  // The operator is looking at the answer as it lands; a desktop popup would
  // only cover the page they are reading.
  if (facts.watching) return false
  // Attribution only filters when both sides are known: an unrecorded
  // initiator or an unset viewer keeps the notification, so a deployment
  // without identities still sees every completion.
  if (facts.viewer === undefined || facts.initiator === undefined) return true
  return facts.viewer === facts.initiator
}

/**
 * Locate the running→stopped edges of the Session list.
 *
 * The Host reports `running` per Session; a Turn ends on the true→false edge.
 * The first observation of a Session only records its state, so opening the
 * page during a Turn, or receiving a fresh baseline, never notifies.
 */
export class TurnRunningEdges {
  private readonly running = new Map<string, boolean>()

  /**
   * Record one Session's running state and report whether it just finished.
   * @param sessionId - Session the state belongs to.
   * @param running - Current running state from the list.
   * @returns true only on a true→false transition.
   */
  observe(sessionId: string, running: boolean): boolean {
    const previous = this.running.get(sessionId)
    if (previous === running) return false
    this.running.set(sessionId, running)
    return previous === true && !running
  }

  /**
   * Drop state for Sessions the list no longer carries.
   * @param present - Session ids in the current list.
   */
  retain(present: ReadonlySet<string>): void {
    for (const sessionId of this.running.keys()) {
      if (!present.has(sessionId)) this.running.delete(sessionId)
    }
  }
}

/** Desktop surface the notifier drives; the browser implementation lives in `apply`. */
export interface TurnNoticeSink {
  /** Current permission for this page. */
  permission(): TurnNoticePermission
  /** Present one notification; activation calls `onActivate`. */
  show(notice: TurnNotice, onActivate: () => void): void
}

/**
 * Deliver Turn notifications within the permission this page holds.
 */
export class TurnNotifier {
  /**
   * @param sink - desktop surface and its current permission.
   * @param copy - localized payload builder for one finished Turn.
   */
  constructor(
    private readonly sink: TurnNoticeSink,
    private readonly copy: (facts: TurnNoticeFacts) => { readonly title: string; readonly body: string },
  ) {}

  /**
   * Notify about one finished Turn when permission and attribution allow it.
   * @param facts - finished-Turn facts for this viewer.
   * @param onActivate - runs when the operator activates the notification.
   * @returns whether a notification was presented.
   */
  notify(facts: TurnNoticeFacts, onActivate: () => void): boolean {
    if (this.sink.permission() !== 'granted') return false
    if (!shouldNotifyTurnFinished(facts)) return false
    this.sink.show({ ...this.copy(facts), sessionId: facts.sessionId }, onActivate)
    return true
  }
}
