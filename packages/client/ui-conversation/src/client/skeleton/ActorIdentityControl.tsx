/**
 * Top-right operator identity control for `template=modellaunch` pages.
 *
 * - Embedded inside MLT or served through `aml-qa-tools.bytedance.net`:
 *   identity comes strictly from MLT's SSO `postMessage` injection and is
 *   displayed read-only (no manual override UI). If opened directly without
 *   an injected identity, a non-dismissible prompt links back to MLT.
 * - Direct devbox / local access (for example `http://10.37.242.122:3080/?template=modellaunch`):
 *   retains the mandatory setup modal and anchored edit popover so developers
 *   can customize their identity locally.
 */
import clsx from 'clsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button, IconUserOutlineRegular, Input, MenuSurface, Modal, useDismissOnOutsidePointer,
  validateModelLaunchActor,
  type WorkspaceLaunch,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { HostObservable, InjectFace, PropsHooks, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import css from './ActorIdentityControl.module.css'

/** Injected data and mutation callback for {@link ActorIdentityControl}. */
export interface ActorIdentityInjected {
  readonly hooks: {
    /** Current page URL launch template and selected group. */
    readonly launch: HostObservable<WorkspaceLaunch>
    /** Current normalized email prefix stored for this browser, or `undefined`. */
    readonly actor: HostObservable<string | undefined>
  }
  /** Persist or clear the operator's email prefix. */
  readonly setActor: (value: string | undefined) => void
}

/** Full props for {@link ActorIdentityControl}. */
export type ActorIdentityControlProps =
  PropsRuntime<'conversation.header.trailing'>
  & PropsLocale<'conversation'>
  & InjectFace<ActorIdentityInjected>
  & PropsHooks<ActorIdentityInjected['hooks']>

type ActorErrorReason = 'required' | 'invalid' | 'tooLong'

const NOOP = (): void => {}
const MLT_WORKBENCH_URL = 'https://mlt.gf.bytedance.net/#/model-launch-workbench'
const MANAGED_PROXY_HOST = 'aml-qa-tools.bytedance.net'

/**
 * Whether manual actor customization is allowed on the current page.
 * Direct devbox/local URLs allow customization; MLT iframes and the managed
 * HTTPS proxy (`aml-qa-tools.bytedance.net`) use MLT-injected SSO identity only.
 * @param win - optional window-like object for tests.
 * @returns true when manual identity input and editing are enabled.
 */
export function allowsCustomModelLaunchActor(
  win: { readonly self: unknown; readonly top: unknown; readonly location: { readonly hostname: string } } | undefined
    = typeof window === 'undefined' ? undefined : window,
): boolean {
  if (win === undefined) return true
  if (win.self !== win.top) return false
  return win.location.hostname.toLowerCase() !== MANAGED_PROXY_HOST
}

/**
 * Top-right identity badge (read-only under MLT/proxy, editable on direct
 * devbox URLs) for `template=modellaunch` pages.
 * @param props - derived slot props supplying the launch template, actor, and locale.
 * @returns the control (and setup/login prompt while unset) on `template=modellaunch`, otherwise null.
 */
export function ActorIdentityControl({ useLaunch, useActor, setActor, t }: ActorIdentityControlProps) {
  const launch = useLaunch(s => s)
  const actor = useActor(s => s)
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<ActorErrorReason | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const popoverInputRef = useRef<HTMLInputElement>(null)

  const isModelLaunch = launch.template === 'modellaunch'
  const allowCustom = allowsCustomModelLaunchActor()
  const embedded = typeof window !== 'undefined' && window.self !== window.top
  const [waitingParent, setWaitingParent] = useState(() => embedded && actor === undefined)
  useEffect(() => {
    if (!waitingParent || actor !== undefined) {
      if (waitingParent) setWaitingParent(false)
      return
    }
    const timer = window.setTimeout(() => { setWaitingParent(false) }, 600)
    return () => { window.clearTimeout(timer) }
  }, [waitingParent, actor])
  const requireSetup = isModelLaunch && actor === undefined && !waitingParent

  const close = useCallback(() => {
    setOpen(false)
    setError(null)
  }, [])

  useDismissOnOutsidePointer(rootRef, allowCustom && open && !requireSetup, (next) => { if (!next) close() })

  useEffect(() => {
    if (!allowCustom || !open || requireSetup) return
    popoverInputRef.current?.focus()
    popoverInputRef.current?.select()
  }, [allowCustom, open, requireSetup])

  useEffect(() => {
    if (!requireSetup) return
    setOpen(false)
    setDraft('')
    setError(null)
  }, [requireSetup])

  if (!isModelLaunch) return null

  if (!allowCustom) {
    const badgeLabel = actor ?? t('actor.trigger.pending')
    const badgeTitle = actor === undefined ? t('actor.trigger.pending') : t('actor.trigger.set', { actor })
    return (
      <div className={css.root} ref={rootRef} data-modellaunch-actor-control="">
        <span
          className={clsx(css.readonlyBadge, actor !== undefined && css.triggerSet)}
          title={badgeTitle}
          aria-label={badgeTitle}
          data-modellaunch-actor-readonly=""
        >
          <IconUserOutlineRegular size={14} className={css.icon} />
          <span className={css.label}>{badgeLabel}</span>
        </span>
        <Modal
          open={requireSetup}
          headless
          onClose={NOOP}
          title={t('actor.mlt.title')}
        >
          <div className={css.modalBody} data-modellaunch-actor-modal="">
            <h2 className={css.modalTitle}>{t('actor.mlt.title')}</h2>
            <p className={css.hint}>{t('actor.mlt.hint')}</p>
          </div>
          <div className={css.modalFooter}>
            <a
              href={MLT_WORKBENCH_URL}
              target="_top"
              className={css.mltLinkButton}
              data-modellaunch-mlt-login=""
            >
              {t('actor.mlt.open')}
            </a>
          </div>
        </Modal>
      </div>
    )
  }

  const toggle = () => {
    if (requireSetup) return
    if (open) {
      close()
      return
    }
    setDraft(actor ?? '')
    setError(null)
    setOpen(true)
  }

  const submit = () => {
    const checked = validateModelLaunchActor(draft)
    if (!checked.ok) {
      setError(checked.reason)
      return
    }
    if (checked.value === undefined) {
      setError('required')
      return
    }
    setActor(checked.value)
    close()
  }

  const errorMessage = (reason: ActorErrorReason): string => {
    if (reason === 'required') return t('actor.error.required')
    return reason === 'tooLong' ? t('actor.error.tooLong') : t('actor.error.invalid')
  }

  return (
    <div className={css.root} ref={rootRef} data-modellaunch-actor-control="">
      <button
        type="button"
        className={clsx(css.trigger, actor !== undefined && css.triggerSet)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={actor === undefined ? t('actor.trigger.unset') : t('actor.trigger.set', { actor })}
        title={actor === undefined ? t('actor.trigger.unset') : t('actor.trigger.set', { actor })}
        onClick={toggle}
      >
        <IconUserOutlineRegular size={14} className={css.icon} />
        <span className={css.label}>{actor ?? t('actor.trigger.unset')}</span>
      </button>
      {open && !requireSetup && (
        <div
          className={css.popover}
          role="dialog"
          aria-label={t('actor.dialog.title')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              close()
            }
          }}
        >
          <MenuSurface className={css.surface}>
            <div className={css.title}>{t('actor.dialog.title')}</div>
            <p className={css.hint}>{t('actor.dialog.hint')}</p>
            <Input
              ref={popoverInputRef}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value)
                if (error !== null) setError(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submit()
                }
              }}
              placeholder={t('actor.input.placeholder')}
              aria-label={t('actor.input.label')}
              autoComplete="username"
            />
            {error !== null && (
              <p className={css.error} role="alert">{errorMessage(error)}</p>
            )}
            <div className={css.actions}>
              <Button variant="ghost" onClick={close}>{t('actor.action.cancel')}</Button>
              <Button variant="primary" onClick={submit}>{t('actor.action.save')}</Button>
            </div>
          </MenuSurface>
        </div>
      )}
      <Modal
        open={requireSetup}
        headless
        onClose={NOOP}
        title={t('actor.dialog.title')}
      >
        <div className={css.modalBody} data-modellaunch-actor-modal="">
          <h2 className={css.modalTitle}>{t('actor.dialog.title')}</h2>
          <p className={css.hint}>{t('actor.dialog.hint')}</p>
          <Input
            data-modal-autofocus=""
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value)
              if (error !== null) setError(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                submit()
              }
            }}
            placeholder={t('actor.input.placeholder')}
            aria-label={t('actor.input.label')}
            autoComplete="username"
          />
          {error !== null && (
            <p className={css.error} role="alert">{errorMessage(error)}</p>
          )}
        </div>
        <div className={css.modalFooter}>
          <Button variant="primary" onClick={submit}>{t('actor.action.save')}</Button>
        </div>
      </Modal>
    </div>
  )
}
