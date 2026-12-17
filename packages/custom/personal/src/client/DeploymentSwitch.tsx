/**
 * 侧边栏底部的一键部署切换按钮（local / 3080 / 3082）。
 * 通过上游原生的 `sidebar.footer.action` slot 注入，不修改 `SidebarRoot.tsx`。
 */
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './DeploymentSwitch.module.css'

const DEPLOYMENTS = [
  { name: 'local', url: 'http://localhost:3080/' },
  { name: '3080', url: 'http://10.37.242.122:3080/' },
  { name: '3082', url: 'http://10.37.242.122:3082/' },
] as const

function isCurrentDeployment(url: string): boolean {
  try {
    return window.location.host === new URL(url).host
  } catch {
    return false
  }
}

export type DeploymentSwitchProps = PropsRuntime<'sidebar.footer.action'> & PropsLocale<'personal'>

export function DeploymentSwitch({ wide, t }: DeploymentSwitchProps) {
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('template') === 'modellaunch') {
    return null
  }
  return (
    <div className={wide ? css.deployments : `${css.deployments} ${css.collapsed}`}>
      {DEPLOYMENTS.map(({ name, url }) => {
        const current = isCurrentDeployment(url)
        return (
          <Tooltip
            key={name}
            label={current
              ? t('deployment.current', { name })
              : t('deployment.switch', { name })}
            delayMs={500}
          >
            <button
              type="button"
              className={css.deployment}
              aria-label={current
                ? t('deployment.current', { name })
                : t('deployment.switch', { name })}
              aria-current={current ? 'page' : undefined}
              data-current={current || undefined}
              onClick={() => {
                if (!current) window.location.assign(url)
              }}
            >
              {name}
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}
