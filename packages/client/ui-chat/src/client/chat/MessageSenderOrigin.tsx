/**
 * Message-sender label rendered above user and steering bubbles on
 * `template=modellaunch` pages. Reads `source.sender` from the durable message
 * source and stays invisible outside `template=modellaunch`.
 */
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  HostObservable, InjectFace, MatchedShare, PropsHooks, PropsRuntime, SlotMap,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './MessageSenderOrigin.module.css'

/** Injected launch state for {@link MessageSenderOrigin}. */
export interface MessageSenderOriginInjected {
  readonly hooks: {
    readonly launch: HostObservable<WorkspaceLaunch>
  }
}

/**
 * Extract a non-empty sender label from a durable message source.
 * @param source - opaque durable `user/message` source record.
 * @returns non-empty sender label, or null when absent or invalid.
 */
export function readMessageSender(source: unknown): string | null {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) return null
  const sender = (source as { readonly sender?: unknown }).sender
  return typeof sender === 'string' && sender !== '' ? sender : null
}

type SenderOriginProps =
  PropsRuntime<'conversation.chat.user.before' | 'conversation.chat.steering.before'>
  & MatchedShare<SlotMap['conversation.chat.user.before'], string>
  & InjectFace<MessageSenderOriginInjected>
  & PropsHooks<MessageSenderOriginInjected['hooks']>

/** Compact sender label placed directly above the user bubble on `template=modellaunch`. */
export function MessageSenderOrigin({ matched, useLaunch }: SenderOriginProps) {
  const launch = useLaunch(s => s)
  if (launch.template !== 'modellaunch') return null
  return (
    <span className={css.sender} data-message-sender="" title={matched}>
      {matched}
    </span>
  )
}
