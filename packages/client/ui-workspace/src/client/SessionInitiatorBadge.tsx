/**
 * Sidebar Session-row initiator decorations for `template=modellaunch` pages.
 * Reads the projected `sessionInitiator` value from the Session list summary
 * without activating the listed Session. Renders nothing outside `modellaunch`.
 */
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable, InjectFace, PropsHooks, PropsLocale, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import { SharedSessionAvatarStack } from './rows/ActorAvatars.tsx'
import { collectSessionActors } from './rows/model-launch-buckets.ts'
import css from './SessionInitiatorBadge.module.css'

/** Injected launch state shared by the row-trailing and hover-card initiator views. */
export interface SessionInitiatorInjected {
  readonly hooks: {
    readonly launch: HostObservable<WorkspaceLaunch>
  }
}

type TrailingProps =
  PropsRuntime<'sidebar.session.row.trailing'>
  & PropsLocale<'workspace'>
  & InjectFace<SessionInitiatorInjected>
  & PropsHooks<SessionInitiatorInjected['hooks']>

type HoverProps =
  PropsRuntime<'sidebar.session.row.hover'>
  & PropsLocale<'workspace'>
  & InjectFace<SessionInitiatorInjected>
  & PropsHooks<SessionInitiatorInjected['hooks']>

/** Compact Feishu avatar stack (initiator + participants) at the end of a Session row on `template=modellaunch`. */
export function SessionInitiatorTrailing({ sessionId, useSessions, useLaunch, t }: TrailingProps) {
  const launch = useLaunch(s => s)
  const summary = useSessions(list => list.byId[sessionId])
  if (launch.template !== 'modellaunch') return null
  const actors = collectSessionActors(summary)
  if (actors.length === 0) return null
  return (
    <span
      style={{ display: 'inline-flex', alignItems: 'center' }}
      data-session-initiator=""
      aria-label={t('initiator.label', { actor: actors[0]! })}
    >
      <SharedSessionAvatarStack actors={actors} />
    </span>
  )
}

/** Full initiator line shown inside a Session row's hover card on `template=modellaunch`. */
export function SessionInitiatorHover({ sessionId, useSessions, useLaunch, t }: HoverProps) {
  const launch = useLaunch(s => s)
  const initiator = useSessions(list => list.byId[sessionId]?.projectionValues?.sessionInitiator ?? null)
  if (launch.template !== 'modellaunch' || initiator === null || initiator === '') return null
  return (
    <div className={css.hoverLine} data-session-initiator-hover="">
      {t('initiator.label', { actor: initiator })}
    </div>
  )
}
