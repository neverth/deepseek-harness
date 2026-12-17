/**
 * The board rail's injected face. The target `conversation.left-rail` slot is
 * declared and typed by ui-conversation; this package only contributes the
 * entry, so no SlotMap merge lives here.
 */

import type { AgentGroupView } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { BoardOpenFileRequest } from './open-file.ts'
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Injected business face of the board rail. */
export interface AgentGroupBoardInjected {
  readonly hooks: {
    /** Current group and template; a templated home shows no board rail. */
    readonly launch: HostObservable<WorkspaceLaunch>
  }
  /**
   * Read the Host's current hand-made group document.
   * @returns the stored groups, including each group's board URL when set.
   */
  loadGroups: () => Promise<readonly AgentGroupView[]>
  /**
   * Open one board file in the native preview of the Session's right sidebar.
   * The path is resolved through this Session's workspace, never opened as a
   * URL or an arbitrary resource address.
   * @param sessionId - root Session whose workspace owns the file.
   * @param request - validated path and optional line anchor.
   */
  openFile: (sessionId: SessionId, request: BoardOpenFileRequest) => void
  /**
   * Reserve the board column's width from the right-panel overlay.
   * @param width - rendered column width in CSS pixels, including borders; zero when absent.
   */
  setConversationRail: (width: number) => void
}
