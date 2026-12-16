import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import type { TurnRailItem } from './turn-rail-items.ts'
import css from './TurnNavigator.module.css'

interface TurnNavigatorProps {
  readonly items: readonly TurnRailItem[]
  readonly activeTurn: number | null
  /** Turn whose jump is still paging history in; its row pulses. */
  readonly busyTurn: number | null
  readonly onNavigate: (item: TurnRailItem) => void
  readonly onHiddenBlur?: () => void
  readonly t: ChatViewSlotProps['t']
}

/** localStorage key for the dragged outline width preference (px). */
const WIDTH_PREF_KEY = 'dsh.chat.turnOutlineWidth'
/**
 * Width the outline takes with no stored preference. The drag handle owns
 * every choice past this one, and narrow left margins shrink the rendered
 * width automatically without overwriting the stored preference.
 */
const DEFAULT_WIDTH = 160
/** Narrowest useful outline: keeps a short readable prefix even on tight left margins. */
const MIN_WIDTH = 60
/** Widest the outline may grow, whatever the margin allows. */
const MAX_WIDTH = 420
/**
 * Space the outline needs beyond the transcript column: its 12px inset from
 * the scrollport's right edge plus an 8px gap before the message column.
 */
const RAIL_GUTTER = 20
/** Minimum usable vertical height (px) required below a docked Session panel. */
const MIN_VERTICAL_BAND = 48

function clampWidth(width: number, max = MAX_WIDTH): number {
  return Math.max(MIN_WIDTH, Math.min(max, Math.round(width)))
}

/** Stored width preference, or the default when absent or damaged. */
function readWidthPreference(): number {
  const raw = localStorage.getItem(WIDTH_PREF_KEY)
  if (raw === null) return DEFAULT_WIDTH
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? clampWidth(parsed) : DEFAULT_WIDTH
}

type OutlineFrameStyle = CSSProperties & {
  readonly '--turn-outline-width': string
  readonly '--turn-rail-top-inset'?: string
}
type PreviewStyle = CSSProperties & { readonly '--turn-preview-top': string }

interface RailLayout {
  readonly rightMargin: number
  readonly panelTopInset: number
  readonly verticallySqueezed: boolean
}

function TurnNavigatorRail({ items, activeTurn, busyTurn, onNavigate, onHiddenBlur, t }: TurnNavigatorProps) {
  const [previewTurn, setPreviewTurn] = useState<number | null>(null)
  const [previewTop, setPreviewTop] = useState(0)
  const [width, setWidth] = useState(readWidthPreference)
  const [dragging, setDragging] = useState(false)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const frameRef = useRef<HTMLElement | null>(null)
  const activeRef = useRef<HTMLButtonElement | null>(null)
  /** While the pointer works the rail, follow must not move it under the hand. */
  const pointerInsideRef = useRef(false)
  const dragBase = useRef({ origin: 0, width: 0, max: MAX_WIDTH })
  const previewId = useId()
  // The outline sits on the scrollport's end (right) margin, reaching across
  // --dsh-chat-end-inset like ChatAside so it stays flush with the scrollport
  // edge while a docked Session panel shifts the transcript left. When a
  // docked Session panel occupies the top-right corner, the rail clears its
  // bottom edge and centers in the remaining vertical band.
  const [layout, setLayout] = useState<RailLayout | null>(null)
  const slotRef = useRef<HTMLDivElement | null>(null)
  const hasRail = items.length >= 2
  useLayoutEffect(() => {
    if (!hasRail || typeof ResizeObserver === 'undefined') return
    const slot = slotRef.current
    const scroller = slot?.closest<HTMLElement>('[data-conversation-scroll]')
    if (slot === null || scroller === null || scroller === undefined) return
    const host = slot.parentElement
    const column = host?.querySelector<HTMLElement>('[data-chat-flow]')
    if (host === null || column === null || column === undefined) return
    const aside = host.querySelector<HTMLElement>('[data-chat-aside]')
    let observedPanel: HTMLElement | null = null
    let lastScrollerWidth = -1
    let lastScrollerHeight = -1
    let lastColumnWidth = -1
    let lastPanelHeight = -1

    const activeDockedPanel = (): HTMLElement | null => {
      const candidate = aside?.querySelector<HTMLElement>('[data-session-panel="docked"]') ?? null
      if (candidate === null || candidate.getAttribute('data-session-panel-motion') === 'exit') return null
      return candidate
    }

    const measure = (): void => {
      const scrollerRect = scroller.getBoundingClientRect()
      const columnRect = column.getBoundingClientRect()
      if (scrollerRect.width <= 0 || columnRect.width <= 0) return
      const panel = activeDockedPanel()
      const panelRect = panel?.getBoundingClientRect() ?? null
      lastScrollerWidth = scrollerRect.width
      lastScrollerHeight = scrollerRect.height
      lastColumnWidth = columnRect.width
      lastPanelHeight = panelRect?.height ?? -1
      // Exclude the scrollport's reserved scrollbar gutter so the rail keeps
      // its full 8px gap from the message column even at tight widths.
      const scrollerRight = scroller.clientWidth > 0
        ? scrollerRect.left + scroller.clientWidth
        : scrollerRect.right
      const rightMargin = Math.floor(scrollerRight - columnRect.right)
      const panelTopInset = panelRect !== null && panelRect.height > 0
        ? Math.max(0, Math.ceil(panelRect.bottom - scrollerRect.top))
        : 0
      const composerRaw = getComputedStyle(scroller).getPropertyValue('--dsh-composer-height').trim()
      const composerHeight = composerRaw.endsWith('px') ? Number.parseFloat(composerRaw) : 152
      const effectiveBand = scrollerRect.height - (Number.isFinite(composerHeight) ? composerHeight : 152)
      const verticallySqueezed = panelTopInset > 0
        && scrollerRect.height > 0
        && effectiveBand - panelTopInset - 48 < MIN_VERTICAL_BAND
      setLayout(prev => (
        prev !== null
        && prev.rightMargin === rightMargin
        && prev.panelTopInset === panelTopInset
        && prev.verticallySqueezed === verticallySqueezed
          ? prev
          : { rightMargin, panelTopInset, verticallySqueezed }
      ))
    }

    const resizeObserver = new ResizeObserver((entries) => {
      // Ignore pure block-size growth of the message column (streaming text)
      // so we do not force layout reads on every streamed line.
      if (entries.length > 0 && entries.every((entry) => {
        if (entry.target === column) return entry.contentRect.width === lastColumnWidth
        if (entry.target === scroller) {
          return entry.contentRect.width === lastScrollerWidth
            && entry.contentRect.height === lastScrollerHeight
        }
        if (entry.target === observedPanel) return entry.contentRect.height === lastPanelHeight
        return false
      })) return
      measure()
    })

    const syncPanelObserver = (): void => {
      const nextPanel = activeDockedPanel()
      if (nextPanel !== observedPanel) {
        if (observedPanel !== null) resizeObserver.unobserve(observedPanel)
        observedPanel = nextPanel
        if (observedPanel !== null) resizeObserver.observe(observedPanel)
      }
      measure()
    }

    resizeObserver.observe(scroller)
    resizeObserver.observe(column)
    const mutationObserver = aside !== null && typeof MutationObserver !== 'undefined'
      ? new MutationObserver(syncPanelObserver)
      : null
    mutationObserver?.observe(aside!, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-session-panel', 'data-session-panel-motion'],
    })
    syncPanelObserver()
    return () => {
      mutationObserver?.disconnect()
      resizeObserver.disconnect()
    }
  }, [hasRail])

  // Keep the active row visible: centre it whenever it leaves the scrollport,
  // unless the reader's pointer is working the rail.
  useEffect(() => {
    const scroller = scrollerRef.current
    const row = activeRef.current
    if (scroller === null || row === null || pointerInsideRef.current) return
    const rowTop = row.offsetTop
    const viewTop = scroller.scrollTop
    const viewHeight = scroller.clientHeight
    if (viewHeight <= 0) return
    if (rowTop >= viewTop && rowTop + row.offsetHeight <= viewTop + viewHeight) return
    const target = Math.max(0, rowTop - viewHeight / 2 + row.offsetHeight / 2)
    const reduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    if (typeof scroller.scrollTo === 'function') {
      scroller.scrollTo({ top: target, behavior: reduced ? 'auto' : 'smooth' })
    } else {
      scroller.scrollTop = target
    }
  }, [activeTurn, items])

  // The preview describes one row, so it opens beside that row's current
  // position inside the scrolled ladder rather than following the pointer.
  const showPreview = useCallback((turn: number, row: HTMLElement): void => {
    const frame = frameRef.current
    if (frame !== null) {
      setPreviewTop(row.getBoundingClientRect().top - frame.getBoundingClientRect().top)
    }
    setPreviewTurn(turn)
  }, [])

  const maxFit = layout === null ? null : layout.rightMargin - RAIL_GUTTER
  const hidden = (maxFit !== null && maxFit < MIN_WIDTH) || layout?.verticallySqueezed === true
  const dragCeiling = maxFit === null ? MAX_WIDTH : Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, maxFit))
  const fittedWidth = Math.min(width, dragCeiling)

  const draggedWidth = (clientX: number): number =>
    // The handle rides the rail's left (inner) edge: dragging leftwards widens it.
    clampWidth(dragBase.current.width - (clientX - dragBase.current.origin), dragBase.current.max)
  const onHandleDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragBase.current = { origin: event.clientX, width: fittedWidth, max: dragCeiling }
    setDragging(true)
  }, [fittedWidth, dragCeiling])
  const onHandleMove = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    setWidth(draggedWidth(event.clientX))
  }, [])
  const onHandleUp = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    setDragging(false)
    localStorage.setItem(WIDTH_PREF_KEY, String(draggedWidth(event.clientX)))
  }, [])

  if (!hasRail) return null
  const preview = items.find(item => item.turn === previewTurn)
  const frameStyle: OutlineFrameStyle = {
    '--turn-outline-width': `${String(fittedWidth)}px`,
    ...(layout !== null && layout.panelTopInset > 0
      ? { '--turn-rail-top-inset': `${String(layout.panelTopInset)}px` }
      : {}),
  }
  return (
    <div ref={slotRef} className={css.slot} style={hidden ? { display: 'none' } : undefined}>
      <nav
        ref={frameRef}
        className={dragging ? `${css.frame} ${css.frameDragging}` : css.frame}
        style={frameStyle}
        aria-label={t('chat.turnNavigation.label')}
        onBlur={(event) => {
          if (event.relatedTarget === null && getComputedStyle(event.currentTarget).display === 'none') onHiddenBlur?.()
        }}
        onPointerEnter={() => { pointerInsideRef.current = true }}
        onPointerLeave={() => {
          pointerInsideRef.current = false
          setPreviewTurn(null)
        }}
      >
        {/* The rail's inner edge resizes it, mirroring the transcript's own
            width handles. */}
        <div
          className={css.handle}
          role="presentation"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
        />
        <div ref={scrollerRef} className={css.scroller}>
          {items.map((item) => {
            const active = item.turn === activeTurn
            const classes = [css.row]
            if (item.anchor.kind === 'unloaded') classes.push(css.rowUnloaded)
            if (active) classes.push(css.rowActive)
            if (item.turn === busyTurn) classes.push(css.rowBusy)
            return (
              <button
                key={item.turn}
                ref={active ? activeRef : undefined}
                type="button"
                className={classes.join(' ')}
                aria-label={t(
                  item.anchor.kind === 'loaded' ? 'chat.turnNavigation.jump' : 'chat.turnNavigation.jumpLoad',
                  { turn: item.turn },
                )}
                aria-current={active ? 'true' : undefined}
                aria-busy={item.turn === busyTurn ? 'true' : undefined}
                aria-describedby={item.turn === previewTurn ? previewId : undefined}
                onClick={() => { onNavigate(item) }}
                onPointerEnter={(event) => { showPreview(item.turn, event.currentTarget) }}
                onFocus={(event) => { showPreview(item.turn, event.currentTarget) }}
                onBlur={() => { setPreviewTurn(null) }}
              >
                {item.prompt || t('chat.turnNavigation.turn', { turn: item.turn })}
              </button>
            )
          })}
        </div>
        {preview !== undefined && !dragging && (
          <div
            id={previewId}
            role="tooltip"
            className={css.preview}
            style={{ '--turn-preview-top': `${String(previewTop)}px` } as PreviewStyle}
          >
            <div className={css.previewPrompt}>
              {preview.prompt || t('chat.turnNavigation.turn', { turn: preview.turn })}
            </div>
            {preview.response !== '' && <div className={css.previewResponse}>{preview.response}</div>}
          </div>
        )}
      </nav>
    </div>
  )
}

/**
 * Standing outline of every known Turn: one always-readable row per Turn
 * carrying its prompt summary, in session order. A loaded row scrolls to its
 * Turn, an unloaded one pages history in first, and the active row keeps
 * itself in view while the pointer is elsewhere. Hover or focus opens the
 * fuller prompt-and-response preview beside that row, and the rail's inner
 * edge drags to a width kept in localStorage.
 *
 * Memoized because it renders one host element per Turn while the enclosing
 * view re-renders on every streaming delta: without the guard a long session
 * rebuilds hundreds of rows per commit for an outline that only changes when
 * a Turn is added, removed, or becomes active. Its props must therefore stay
 * referentially stable across those commits.
 */
export const TurnNavigator = memo(TurnNavigatorRail)
