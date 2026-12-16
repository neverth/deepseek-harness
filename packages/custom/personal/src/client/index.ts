/**
 * 个人外挂插件 Client 侧入口。
 *
 * 通过上游既有 Slot 注册：
 * - `sidebar.footer.action`：本机多部署切换（local / 3080 / 3082）
 * - `conversation.input.left`：手动刷新会话标题按钮
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PERSONAL_REFRESH_TITLE_PATH } from '../shared.ts'
import { DeploymentSwitch } from './DeploymentSwitch.tsx'
import { RefreshTitle } from './RefreshTitle.tsx'
import { en, zh, type PersonalLocaleKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    personal: PersonalLocaleKey
  }
}

const NS = 'personal'

export const inject = ['slots', 'locale']

async function requestRefreshTitle(sessionId: SessionId): Promise<boolean> {
  try {
    const response = await fetch(PERSONAL_REFRESH_TITLE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
    if (!response.ok) return false
    const data = await response.json() as { accepted?: unknown }
    return data.accepted === true
  } catch (error) {
    console.error('[personal] refresh title failed:', error)
    return false
  }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'personal: locale dictionaries')
  const t = ctx.locale.bind(NS) as (key: PersonalLocaleKey, params?: Record<string, string | number>) => string

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'personal-deployment-switch',
    order: -10,
    inject: () => ({ t }),
  }, DeploymentSwitch))

  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'personal-refresh-title',
    order: 10,
    inject: () => ({ refreshTitle: requestRefreshTitle, t }),
  }, RefreshTitle))
}
