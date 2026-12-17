/**
 * Browser-safe request, result, and state-stream vocabulary for the Workspace
 * and directory-picking Remote namespaces this package owns. The picking seam
 * declares its own listing types, so they are re-exported here rather than
 * restated: a browser consumer reads the very declaration the backend answers.
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionActivity, WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

export type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
export type {
  SessionActivity, SessionActivityItem, SessionActivityKind, SessionActivityKindMap,
} from '@deepseek-ai/dsh-workspace/types'
export type { DirectoryEntry, DirectoryListing } from '@deepseek-ai/dsh-host-directory-picker/types'

/** Sidebar view document: the browser's whole persisted viewing state. */
export interface WorkspaceViewDocument {
  readonly groupBy: 'workspace' | 'workspace-tree' | 'flat' | 'custom'
  readonly orderBy: 'manual' | 'updated'
  readonly groupExpansion: Record<string, boolean>
  readonly sessionOrderByAccount: Record<string, string[]>
  readonly customGroups: { readonly id: string; readonly name: string; readonly creator?: string | undefined }[]
  readonly customMembers: Record<string, string[]>
  readonly customGroupSeq: number
  readonly archivedFilter?: 'default' | 'show' | 'only' | undefined
}

/** One stored snapshot of the sidebar view document. */
export interface WorkspaceViewSnapshot {
  readonly takenAt: string
  readonly document: WorkspaceViewDocument
}

/** One actor's Host-persisted sidebar filter preference. */
export interface ActorPreference {
  /** Whether the sidebar shows only Sessions/groups related to this actor. */
  readonly onlyMine: boolean
}

/** One durable Workspace projected for browser consumers. */
export interface WorkspaceView {
  readonly workspaceId: WorkspaceId
  /** Canonical host directory path. */
  readonly path: string
  /** User-visible title. */
  readonly title: string
  /** Sessions accounted to this Workspace in manual order. */
  readonly sessionIds: readonly SessionId[]
  /** ISO-8601 creation instant. */
  readonly createdAt: string
  /** ISO-8601 last-mutation instant. */
  readonly updatedAt: string
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** The requested directory cannot back a Workspace. */
    'workspace/invalid-path': { readonly path: string }
    /** Another Workspace already uses the requested name. */
    'workspace/name-conflict': { readonly name: string }
    /**
     * The Session still has running work — its own turn, a subagent, a
     * background job, or an active schedule — so archiving was refused
     * without a write; `activity` names what must stop first.
     */
    'workspace/session-active': {
      readonly sessionId: SessionId
      readonly activity: readonly SessionActivity[]
    }
    /**
     * At least one of the Workspace's unarchived Sessions still has running
     * work, so archiving its Sessions was refused without a write; `sessions`
     * names every active Session and what must stop first.
     */
    'workspace/sessions-active': {
      readonly workspaceId: WorkspaceId
      readonly sessions: readonly {
        readonly sessionId: SessionId
        readonly activity: readonly SessionActivity[]
      }[]
    }
    /** The Session or its anchor is not in the Workspace's manual order. */
    'workspace/move-invalid': {
      readonly workspaceId: WorkspaceId
      readonly sessionId: SessionId
      readonly beforeSessionId?: SessionId
    }
    /** The verb needs an interaction the composed backend does not serve. */
    'directory-picker/unavailable': { readonly capability: string }
    /** The target is not fully qualified, or the backend cannot list it. */
    'directory-picker/unreadable': { readonly path: string }
    /** A child of that name is already there. */
    'directory-picker/exists': { readonly path: string }
    /** The parent is not fully qualified, the name is not one segment, or creation failed. */
    'directory-picker/create-failed': { readonly path: string }
  }
}

/** Existing directory requested for Workspace adoption. */
export interface WorkspaceCreateRequest {
  readonly path: string
}

/** Created or previously registered Workspace. */
export interface WorkspaceCreateValue {
  readonly workspace: WorkspaceView
  readonly created: boolean
}

/** Workspace title mutation. */
export interface WorkspaceRenameRequest {
  readonly workspaceId: WorkspaceId
  readonly title: string
}

/** Workspace mutation returning the complete changed row. */
export interface WorkspaceValue {
  readonly workspace: WorkspaceView
}

/** Workspace registration deletion. */
export interface WorkspaceDeleteRequest {
  readonly workspaceId: WorkspaceId
}

/** Receipt after one Workspace registration is deleted. */
export interface WorkspaceDeleteValue {
  readonly deleted: true
}

/** DOM-insertBefore-like Workspace order mutation. */
export interface WorkspaceInsertBeforeRequest {
  readonly workspaceId: WorkspaceId
  readonly beforeWorkspaceId?: WorkspaceId
}

/** Complete Workspace registry order after a mutation. */
export interface WorkspaceOrderValue {
  readonly workspaceIds: readonly WorkspaceId[]
}

/** One client's push of its current sidebar view document. */
export interface WorkspaceViewSnapshotRequest {
  readonly document: WorkspaceViewDocument
}

/** One hand-made sidebar group as the Host stores it. */
export interface AgentGroupView {
  /** Browser-local identity; prefixed so it never collides with a Workspace id. */
  readonly id: string
  /** User-visible group name. */
  readonly name: string
  /** Member Session ids in the user's arranged order. */
  readonly sessionIds: readonly SessionId[]
  /**
   * Upstream page the Host proxies into this group's board column, written by
   * the `set_group_board` tool. Absent while the group has no board.
   */
  readonly boardUrl?: string | undefined
  /**
   * Optional creator label recorded when the group is created. Once stored on
   * the Host, later browser pushes keep the original value.
   */
  readonly creator?: string | undefined
}

/** Complete hand-made group document accepted from and echoed to a browser. */
export interface AgentGroupsValue {
  readonly groups: readonly AgentGroupView[]
}

/** One client's push of its complete hand-made group document. */
export interface WorkspaceSaveGroupsRequest {
  readonly groups: readonly AgentGroupView[]
}

/** Read one actor's Host-persisted sidebar filter preference. */
export interface WorkspaceGetActorPreferenceRequest {
  readonly actor: string
}

/** Save one actor's Host-persisted sidebar filter preference. */
export interface WorkspaceSetActorPreferenceRequest {
  readonly actor: string
  readonly onlyMine: boolean
}

/** DOM-insertBefore-like Session membership order mutation. */
export interface WorkspaceInsertSessionBeforeRequest {
  readonly workspaceId: WorkspaceId
  readonly sessionId: SessionId
  readonly beforeSessionId?: SessionId
}

/** Session requested for archival from Workspace grouping surfaces. */
export interface WorkspaceArchiveSessionRequest {
  readonly sessionId: SessionId
  /**
   * Stop the Session's running work — its turn, subagent descendants, owned
   * background jobs, and active schedules — instead of refusing the archive
   * as `workspace/session-active`. The stops are requested before the
   * archive write and are not awaited; the response arrives once the archive
   * set is durable.
   */
  readonly stopActivity?: boolean
}

/** Session requested for restoration from the archived Session list. */
export interface WorkspaceUnarchiveSessionRequest {
  readonly sessionId: SessionId
}

/** Complete archived Session set after a mutation. */
export interface WorkspaceArchiveValue {
  readonly archivedSessionIds: readonly SessionId[]
}

/** Workspace whose unarchived Sessions are requested for archival. */
export interface WorkspaceArchiveAllSessionsRequest {
  readonly workspaceId: WorkspaceId
}

/** Archive result for one Workspace's Sessions. */
export interface WorkspaceArchiveAllSessionsValue extends WorkspaceArchiveValue {
  /** Sessions this call archived, in Workspace order; empty when every member was already archived. */
  readonly newlyArchivedSessionIds: readonly SessionId[]
}

/** Session requested for pinning ahead of unpinned Sessions on grouping surfaces. */
export interface WorkspacePinSessionRequest {
  readonly sessionId: SessionId
}

/** Session requested for removal from the pin set. */
export interface WorkspaceUnpinSessionRequest {
  readonly sessionId: SessionId
}

/** Complete pinned Session set after a mutation, most recently pinned first. */
export interface WorkspacePinValue {
  readonly pinnedSessionIds: readonly SessionId[]
}

/** Complete reconnect baseline for Workspace browser state. */
export interface WorkspaceBaseline {
  readonly items: readonly WorkspaceView[]
  readonly archivedSessionIds: readonly SessionId[]
  /** Registry-global pin set, most recently pinned first. */
  readonly pinnedSessionIds: readonly SessionId[]
}

/**
 * One ordered Workspace change after a generation's baseline. `replace`
 * carries the complete state that supersedes everything delivered before it
 * in the generation; it is a change, not a new generation's opening frame.
 */
export type WorkspaceFollowIncrement =
  | { readonly type: 'replace'; readonly value: WorkspaceBaseline }
  | { readonly type: 'upsert'; readonly workspace: WorkspaceView }
  | { readonly type: 'remove'; readonly workspaceId: WorkspaceId }
  | { readonly type: 'order'; readonly workspaceIds: readonly WorkspaceId[] }
  | { readonly type: 'archived'; readonly archivedSessionIds: readonly SessionId[] }
  | { readonly type: 'pinned'; readonly pinnedSessionIds: readonly SessionId[] }

/** Workspace state stream; every generation starts with exactly one baseline. */
export type WorkspaceFollowFrame =
  | { readonly type: 'baseline'; readonly value: WorkspaceBaseline }
  | WorkspaceFollowIncrement
