/** Window-chrome controls for the fully hidden sidebar (frame shell.leading seat). */
import {
  IconChevronLeftOutlineRegular, IconNewChatOutlineRegular, IconPanelLeftOutlineRegular, IconPlusOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// Type-only: pulls the frame's shell.leading slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarRootInjected } from './contract/slots.ts'
import css from './HeaderLeadingControls.module.css'

/** Full props of the shell.leading occupant. */
export type HeaderLeadingControlsProps =
  PropsRuntime<'shell.leading'>
  & InjectFace<SidebarRootInjected>
  & PropsLocale<'sidebar'>

/**
 * Sidebar-open and New Session controls in the frame's window-chrome seat.
 * The frame mounts this seat for hidden sidebars and owns its placement.
 * Web shows only the sidebar opener; Desktop also retains New Session.
 * @param props - Injected sidebar actions, the global access Hook, and the sidebar locale seat.
 * @returns the sidebar toggle, plus New Session on Desktop while access allows `session/create`.
 */
export function HeaderLeadingControls({
  toggleSidebar, startSession, startFreshSession, trackEntryClick, useRemoteAccess, useShortcuts, useLaunch, useLaunchGroup, t,
}: HeaderLeadingControlsProps) {
  // A page whose access snapshot excludes starting a Session keeps only the sidebar toggle here.
  const canStartSession = useRemoteAccess('session/create')
  const desktop = document.documentElement.hasAttribute('data-platform')
  const shortcut = useShortcuts(rows => rows.find(row => row.id === 'sidebar.left.toggle'))
  const newShortcut = useShortcuts(rows => rows.find(row => row.id === 'session.new'))
  const launch = useLaunch(state => state)
  const launchGroup = useLaunchGroup(state => state)
  const templateMode = launch.template === 'modellaunch'
  const grouped = templateMode && launch.groupId !== undefined
  const newSessionLabel = templateMode ? t('session.fresh') : t('session.new.label')
  const newSessionTooltip = templateMode ? t('session.fresh.tooltip') : newSessionLabel
  const inGroupTooltip = launchGroup !== null
    ? t('session.inGroup.tooltipNamed', { name: launchGroup.name })
    : t('session.inGroup.tooltip')
  return (
    <div className={css.controls}>
      {templateMode && (
        <Tooltip label={t('modellaunch.backToMlt')} delayMs={500}>
          <a
            href="https://mlt.gf.bytedance.net/"
            target="_top"
            className={css.iconButton}
            aria-label={t('modellaunch.backToMlt')}
            data-back-to-mlt=""
          >
            <IconChevronLeftOutlineRegular size={16} />
          </a>
        </Tooltip>
      )}
      <Tooltip label={t('toggle.open')} shortcutKeys={shortcut?.keys} delayMs={500}>
        <button
          data-sidebar-opener
          type="button"
          className={css.iconButton}
          aria-label={t('toggle.open')}
          aria-keyshortcuts={shortcut?.aria}
          onClick={() => { toggleSidebar() }}
        >
          <IconPanelLeftOutlineRegular size={16} />
        </button>
      </Tooltip>
      {desktop && canStartSession && grouped && (
        <>
          <Tooltip label={t('session.fresh.tooltip')} delayMs={500}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t('session.fresh')}
              onClick={() => {
                trackEntryClick({ menu_name: 'new_session', position: 'titlebar' })
                startFreshSession()
              }}
            >
              <IconPlusOutlineRegular size={16} />
            </button>
          </Tooltip>
          <Tooltip label={inGroupTooltip} delayMs={500}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t('session.inGroup')}
              onClick={() => {
                trackEntryClick({ menu_name: 'new_session', position: 'titlebar' })
                startSession()
              }}
            >
              <IconNewChatOutlineRegular size={16} />
            </button>
          </Tooltip>
        </>
      )}
      {desktop && canStartSession && !grouped && (
        <Tooltip label={newSessionTooltip} shortcutKeys={newShortcut?.keys} delayMs={500}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={newSessionLabel}
            aria-keyshortcuts={newShortcut?.aria}
            onClick={() => {
              trackEntryClick({ menu_name: 'new_session', position: 'titlebar' })
              if (templateMode) startFreshSession()
              else startSession()
            }}
          >
            <IconNewChatOutlineRegular size={16} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
