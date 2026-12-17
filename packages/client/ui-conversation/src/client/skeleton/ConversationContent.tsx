import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { IconChevronDownOutlineRegular, IconFolderCloseRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { ConversationContentProps, ConversationViewsProps, InputZone } from '../contract/slots.ts'
import { HeroShell, WorkspaceChip, workspaceLabel } from './EmptyHero.tsx'
import { MODEL_LAUNCH_FILLED_TOAST, ModelLaunchModal } from './ModelLaunchModal.tsx'
import css from './ConversationRoot.module.css'

function ConversationSessionView({ renderSlot }: ConversationViewsProps) {
  return renderSlot('conversation.session', {})
}

function NoConversationWidthControls() {
  return null
}

/** 窄屏/移动端阈值（px）：低于该宽度时主列底栏输入框收纳为浮动触发按钮。 */
const MOBILE_MAX = 768

/**
 * Render the shared Conversation body and its occurrence-selected local Components.
 * @param props - Factory input, standard Session sources, and Conversation seats.
 * @returns the Conversation view, Composer, and optional width controls.
 */
export function ConversationContent(props: ConversationContentProps) {
  const {
    sessionId, phase, hero, useSession, useSessions, useSessionStatus,
    useWorkspaces, useInput, useComposerBlock, useWorkspaceMark, useLaunch, useLaunchGroup, renderSlot, renderSlotChain,
    moveDraft, prefillPrompt, startFreshSession, t, useFactorySlot,
  } = props
  const session = useSession(snapshot => snapshot)
  const Views = useFactorySlot('views', ConversationSessionView)
  const WidthControls = useFactorySlot('widthControls', NoConversationWidthControls)
  const [body, setBody] = useState<HTMLDivElement | null>(null)
  const pendingInteraction = useSessionStatus(snapshot =>
    sessionId === undefined ? undefined : snapshot.get(sessionId)?.pendingInteraction)
  const inputState = useInput(s => s)
  const cwd = useSessions(s => sessionId === undefined ? undefined : s.byId[sessionId]?.cwd)
  const workspaces = useWorkspaces(s => s)
  // A plugin this package cannot import (ui-model-selection) says this session cannot
  // send; its reason is already localized by whoever raised it.
  const composerBlock = useComposerBlock(block => block)
  const marked = useWorkspaceMark(registered => registered)

  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingWorkspaceId, setPendingWorkspaceId] = useState<WorkspaceId | undefined>()
  const [modelLaunchOpen, setModelLaunchOpen] = useState(false)
  const [prefillToastSeq, setPrefillToastSeq] = useState(0)
  const pickerAnchor = useRef<HTMLButtonElement>(null)
  const [mobile, setMobile] = useState(false)
  const [composerOpen, setComposerOpen] = useState(false)
  const mainColumn = props.variant !== 'embedded'
  useLayoutEffect(() => {
    if (body === null || !mainColumn) return
    const measure = () => {
      setMobile(body.offsetWidth > 0 && body.offsetWidth <= MOBILE_MAX)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(body)
    measure()
    return () => { observer.disconnect() }
  }, [body, mainColumn])
  useEffect(() => {
    if (!composerOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setComposerOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown) }
  }, [composerOpen])

  // Publishes the two live measurements floating View chrome reads off the
  // scroll body: the seat's height as --dsh-composer-height, so controls clear
  // the composer as it grows, and the scrollport's own height as
  // --dsh-conversation-viewport-height, so a control can sit in the band the
  // seat leaves visible. Both are registered inheriting properties
  // (ConversationRoot.module.css) written as computed pixels; readers keep
  // their 100dvh/152px fallbacks. The transcript and the composer seat reset
  // them, so only the floating chrome is restyled. The scrollport's width goes
  // on the body as --dsh-conversation-viewport-width, where the end reserve's
  // lengths derive from it for the scrollport and the width handles alike; the
  // width counts the scrollport's padding, so the inset it sizes does not
  // change it. Callback ref, not an effect; stable identity prevents observer
  // churn while the first blank session fills the resident body outlet.
  const seatObserver = useRef<ResizeObserver | null>(null)
  const seatResizeRef = useCallback((seat: HTMLDivElement | null): void => {
    seatObserver.current?.disconnect()
    seatObserver.current = null
    const scroller = seat?.parentElement ?? null
    if (seat === null || scroller === null) return
    const content = scroller.closest<HTMLElement>('[data-conversation-content]')
    /* v8 ignore next -- the scroll body renders only inside the Conversation body. */
    if (content === null) return
    let width: number | undefined
    // Each measurement is written only when its own value changes: the observer
    // reports both boxes whenever either moves, and repeating a value would
    // restyle every inheritor of it for nothing.
    let seatHeight: number | undefined
    let viewportHeight: number | undefined
    seatObserver.current = new ResizeObserver(() => {
      if (seat.offsetHeight !== seatHeight) {
        seatHeight = seat.offsetHeight
        content.style.setProperty('--dsh-composer-height', `${seatHeight}px`)
      }
      if (scroller.clientHeight !== viewportHeight) {
        viewportHeight = scroller.clientHeight
        scroller.style.setProperty('--dsh-conversation-viewport-height', `${viewportHeight}px`)
      }
      // The body is an ancestor of the whole transcript: write its property only when the width changes,
      // not on every report of the composer's height.
      if (scroller.clientWidth === width) return
      width = scroller.clientWidth
      content.style.setProperty('--dsh-conversation-viewport-width', `${width}px`)
    })
    seatObserver.current.observe(seat)
    // The scrollport's border box: its end inset changes only the content box, and no published length depends on that.
    seatObserver.current.observe(scroller, { box: 'border-box' })
  }, [])

  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(workspace => workspace.sessionIds.includes(sessionId))
  const pendingWorkspace = workspaces.items.find(
    workspace => workspace.workspaceId === pendingWorkspaceId,
  )

  // Clear the pending pick once the session lands in it, or when the picked
  // workspace disappears from a ready list (deleted from the sidebar).
  useEffect(() => {
    if (pendingWorkspaceId === undefined) return
    if (sessionWorkspace?.workspaceId === pendingWorkspaceId
      || (workspaces.phase === 'ready' && pendingWorkspace === undefined)) {
      setPendingWorkspaceId(undefined)
    }
  }, [pendingWorkspaceId, sessionWorkspace?.workspaceId, workspaces.phase, pendingWorkspace])

  const zone: InputZone | undefined =
    session === undefined || inputState === undefined ? undefined : { session, input: inputState }

  // The chip is a selector; label resolution walks the flow top-down:
  //   1. a just-picked workspace (pending) → its title;
  //   2. cold start, no session yet → placeholder ("Choose workspace");
  //   3. the blank session's workspace is in the list → its title;
  //   4. list still loading → cwd folder name bridges so the title does not
  //      flash on refresh (empty cwd → placeholder);
  //   5. list ready but no owning workspace (deleted from the sidebar) →
  //      placeholder, never the deleted folder's name via cwd.
  // A title still automatic reads in the reader's language, matching the
  // sidebar row the same Workspace has there.
  const storedChipTitle = pendingWorkspace?.title
    ?? (sessionId === undefined
      ? undefined
      : sessionWorkspace?.title
        ?? (workspaces.phase === 'ready' || cwd === undefined || cwd === ''
          ? undefined
          : workspaceLabel(cwd)))
  const chipTitle = storedChipTitle === undefined
    ? undefined
    : workspaceDisplayTitle(storedChipTitle, t('workspace.defaultName'))

  const toggleWorkspacePicker = useCallback((): void => { setPickerOpen(open => !open) }, [])
  const heroWorkspaceRow = (
    <div className={css.heroWorkspaceRow}>
      <WorkspaceChip
        buttonRef={pickerAnchor}
        label={chipTitle}
        renderSlot={renderSlot}
        // A mark describes this Session, so it shows only while the control names this Session's workspace: not on
        // the placeholder, and not while a picked workspace is waiting for its own Session.
        marked={marked && sessionId !== undefined && chipTitle !== undefined && pendingWorkspace === undefined}
        menuOpen={pickerOpen}
        onClick={toggleWorkspacePicker}
        t={t}
      />
      {renderSlot('conversation.hero.workspace', {
        open: pickerOpen,
        anchorRef: pickerAnchor,
        selectedId: pendingWorkspaceId ?? sessionWorkspace?.workspaceId,
        onPick: (workspaceId) => {
          setPickerOpen(false)
          setPendingWorkspaceId(workspaceId)
          void props.onWorkspaceSelected(workspaceId, moveDraft).catch(() => {
            setPendingWorkspaceId(current => current === workspaceId ? undefined : current)
          })
        },
        onClose: () => { setPickerOpen(false) },
      })}
      {renderSlot('conversation.hero.agentPreset', {})}
      {sessionId === undefined ? null : <div className={css.heroOptions}>{renderSlot('conversation.hero.options', {})}</div>}
    </div>
  )

  // The placeholder chip ("Choose workspace") and the Workspace-trigger input travel
  // together: no workspace picked yet (cold start, no session at all), or a
  // blank session whose workspace vanished (deleted from the sidebar). The
  // bar is ONE session-maybe slot rendered unconditionally — inert is a prop,
  // not a different tree, so the textarea DOM survives the transition.
  const inert = sessionId === undefined || (hero && chipTitle === undefined)
  // A templated launch drops the model-launch chrome. Its home form (no group)
  // also fixes the Workspace and offers ready-made task prompts.
  const launch = useLaunch(state => state)
  const launchGroup = useLaunchGroup(state => state)
  const templateMode = launch.template === 'modellaunch'
  const templateHome = templateMode && launch.groupId === undefined
  // A raised block is the same inert posture with the blocker's own reason:
  // one disabled textarea, never a second tree. The no-workspace state wins
  // when both hold — picking a workspace is the earlier prerequisite.
  const blocked = !inert && composerBlock !== undefined
  const inputBar = renderSlot('conversation.composer.bar', {
    variant: hero ? 'hero' : 'composer',
    occurrence: props.variant,
    ...(inert
      ? {
        disabled: true,
        placeholder: t('placeholder.workspace'),
        workspacePickerOpen: pickerOpen,
        onRequestWorkspace: () => { setPickerOpen(true) },
      }
      : blocked
        // `blocked`, not `disabled`: the bar refuses input either way, but a
        // block keeps the model seat live because choosing a model is how the
        // user clears it.
        ? { blocked: composerBlock, placeholder: composerBlock.reason }
        : hero ? { placeholder: t('placeholder.hero') } : {}),
  })

  const composerBar = (
    <div className={clsx(css.composerStack, hero && css.composerHero)}>
      {hero && (
        <HeroShell
          t={t}
          renderSlot={renderSlot}
          headline={props.headline}
          standalone={props.variant !== 'embedded'}
          brand={!templateMode}
        />
      )}
      {hero && !templateHome && heroWorkspaceRow}
      {hero && templateMode && !templateHome && launchGroup !== null && (
        <div className={css.groupContextBanner} data-group-context-banner="">
          <div className={css.groupContextLead}>
            <IconFolderCloseRegular className={css.groupContextIcon} size={16} />
            <div className={css.groupContextText}>
              <div className={css.groupContextTitle}>
                {launchGroup.creator !== undefined
                  ? t('hero.groupContext.titleWithCreator', { name: launchGroup.name, creator: launchGroup.creator })
                  : t('hero.groupContext.title', { name: launchGroup.name })}
              </div>
              <div className={css.groupContextDetail}>{t('hero.groupContext.detail')}</div>
            </div>
          </div>
          <button
            type="button"
            className={css.groupContextSwitch}
            onClick={() => { startFreshSession() }}
          >
            {t('hero.groupContext.switchFresh')}
          </button>
        </div>
      )}
      {zone !== undefined && renderSlot('conversation.input.dock', zone)}
      {inputBar}
      {hero && templateHome && (
        <section className={css.recommendations} aria-label={t('hero.recommend.title')}>
          <div className={css.recommendationsTitle}>{t('hero.recommend.title')}</div>
          <button
            type="button"
            className={css.recommendationCard}
            onClick={() => { setModelLaunchOpen(true) }}
          >
            <span className={css.recommendationName}>{t('hero.recommend.modelLaunch.title')}</span>
            <span className={css.recommendationTag}>{t('hero.recommend.modelLaunch.tag')}</span>
            <span className={css.recommendationReason}>{t('hero.recommend.modelLaunch.description')}</span>
          </button>
        </section>
      )}
    </div>
  )

  const composer = renderSlotChain(
    'conversation.composer',
    { sessionId, session, pendingInteraction },
    { fallback: composerBar, fallbackOnly: sessionId === undefined, overlay: true },
  )

  // Sticky wraps the whole chain output (fallback + elected overlay), not
  // only `.composerStack`: overlay:true renders those as siblings, and sticky
  // on the fallback alone would leave a business-owned takeover at the content
  // end off-screen when the user is not pinned to the floor.
  const collapsedComposer = mainColumn && mobile && phase === 'active' && !composerOpen
  const composerSeat = (
    <div
      ref={seatResizeRef}
      className={css.composerSeat}
      data-composer-seat=""
      data-conversation-region="composer"
      {...collapsedComposer ? { 'data-composer-collapsed': '' } : {}}
    >
      {composer}
    </div>
  )

  return (
    <div
      ref={setBody}
      className={clsx(css.body, props.variant === 'embedded' && css.embeddedBody)}
      data-conversation-content=""
      data-conversation-variant={props.variant}
      data-conversation-session={sessionId}
      data-conversation-region="chat"
      data-content-phase={phase}
      data-mobile={mobile || undefined}
    >
      {/* The frame wraps the scroll body in every phase, so leaving the home keeps the composer mounted. */}
      {renderSlot('conversation.hero.frame', { hero: hero && props.variant !== 'embedded' }, {
        children: (
          <div className={css.scrollBody} data-conversation-scroll="">
            {sessionId === undefined ? null : <Views />}
            {composerSeat}
          </div>
        ),
      })}
      {mainColumn && mobile && phase === 'active' && (
        <button
          type="button"
          className={css.composerTrigger}
          data-composer-open={composerOpen || undefined}
          aria-expanded={composerOpen}
          aria-label={composerOpen ? t('input.close') : t('input.open')}
          onClick={() => { setComposerOpen(open => !open) }}
        >
          {composerOpen ? <IconChevronDownOutlineRegular size={18} /> : t('input.open')}
        </button>
      )}
      <WidthControls container={body} phase={phase} />
      <ModelLaunchModal
        open={modelLaunchOpen}
        onClose={() => { setModelLaunchOpen(false) }}
        onConfirm={(prompt) => {
          prefillPrompt(prompt)
          setModelLaunchOpen(false)
          setPrefillToastSeq(seq => seq + 1)
        }}
      />
      {prefillToastSeq > 0 && (
        <Toast
          key={prefillToastSeq}
          tone="success"
          text={MODEL_LAUNCH_FILLED_TOAST}
          anchor={body}
          holdMs={4000}
          onDone={() => { setPrefillToastSeq(0) }}
        />
      )}
    </div>
  )
}
