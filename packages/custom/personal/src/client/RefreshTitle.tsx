/**
 * 输入框左侧工具行的「刷新标题」按钮。
 * 通过上游 `conversation.input.left` slot 注入，调用独立端点 `/api/personal/refresh-title`。
 */
import { useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import css from './RefreshTitle.module.css'

const CONFIRMED_MS = 1000

export interface RefreshTitleInjected {
  refreshTitle: (sessionId: SessionId) => Promise<boolean>
}

export type RefreshTitleProps =
  PropsRuntime<'conversation.input.left'>
  & InjectFace<RefreshTitleInjected>
  & PropsLocale<'personal'>

export function RefreshTitle({ sessionId, refreshTitle, t }: RefreshTitleProps) {
  const [phase, setPhase] = useState<'idle' | 'pending' | 'confirmed'>('idle')
  const run = (): void => {
    if (phase !== 'idle') return
    setPhase('pending')
    void refreshTitle(sessionId).then((accepted) => {
      if (!accepted) {
        setPhase('idle')
        return
      }
      setPhase('confirmed')
      window.setTimeout(() => { setPhase('idle') }, CONFIRMED_MS)
    })
  }
  const label = phase === 'confirmed'
    ? t('regenerate.confirmed')
    : phase === 'pending' ? t('regenerate.pending') : t('regenerate')
  return (
    <button
      type="button"
      className={css.regenerate}
      disabled={phase === 'pending'}
      onClick={run}
    >
      <IconRefreshOutlineRegular />
      <span className={css.label}>{label}</span>
    </button>
  )
}
