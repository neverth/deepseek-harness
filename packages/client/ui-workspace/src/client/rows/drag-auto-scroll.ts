/** Native drag-and-drop acceptance, edge auto-scrolling, and drop-half helpers shared by sidebar row trees. */
import { useEffect } from 'react'

/**
 * Accept the native drag at document level while a row drag is active: row
 * hover still owns the insertion marker, and releasing outside the list must
 * not be rendered as a rejected drop before dragend commits that last marker.
 * @param active - whether a row or header drag is in flight.
 */
export function useNativeDragAcceptance(active: boolean): void {
  useEffect(() => {
    if (!active) return
    const acceptDrag = (event: DragEvent): void => {
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    }
    const acceptDrop = (event: DragEvent): void => { event.preventDefault() }
    document.addEventListener('dragover', acceptDrag)
    document.addEventListener('drop', acceptDrop)
    return () => {
      document.removeEventListener('dragover', acceptDrag)
      document.removeEventListener('drop', acceptDrop)
    }
  }, [active])
}

/** Distance from a scroller's edge where a row drag starts auto-scrolling. */
const DRAG_SCROLL_EDGE_PX = 56
/** Fastest auto-scroll travel per animation frame. */
const DRAG_SCROLL_MAX_STEP_PX = 12

/**
 * Auto-scroll step for a pointer `offsetY` into a container `height` tall:
 * negative near the top edge, positive near the bottom, zero between. The
 * speed ramps up as the pointer approaches the edge.
 * @param offsetY - pointer distance from the container's top edge.
 * @param height - container height in CSS pixels.
 * @returns the signed scroll step for one frame.
 */
function dragScrollStep(offsetY: number, height: number): number {
  if (height <= 0) return 0
  const towardTop = Math.min(DRAG_SCROLL_EDGE_PX, DRAG_SCROLL_EDGE_PX - offsetY)
  if (towardTop > 0) return -Math.ceil(towardTop * DRAG_SCROLL_MAX_STEP_PX / DRAG_SCROLL_EDGE_PX)
  const towardBottom = Math.min(DRAG_SCROLL_EDGE_PX, offsetY - (height - DRAG_SCROLL_EDGE_PX))
  if (towardBottom > 0) return Math.ceil(towardBottom * DRAG_SCROLL_MAX_STEP_PX / DRAG_SCROLL_EDGE_PX)
  return 0
}

/**
 * Scroll the element under a row drag toward the pointer's edge band. Native
 * drag-and-drop never scrolls a container, so without this a drop target below
 * the first screenful stays unreachable. The innermost scrollable ancestor
 * moves first; once it cannot move further the next one takes over, so the
 * section seat and the sidebar viewport both travel on one gesture.
 * @param target - element currently under the dragged pointer.
 * @param clientY - pointer position in viewport coordinates.
 */
function scrollDragPointerIntoView(target: EventTarget | null, clientY: number): void {
  if (!(target instanceof Element)) return
  for (let node: Element | null = target; node !== null; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue
    const overflow = getComputedStyle(node).overflowY
    if (overflow !== 'auto' && overflow !== 'scroll') continue
    const room = node.scrollHeight - node.clientHeight
    if (room <= 0) continue
    const rect = node.getBoundingClientRect()
    const step = dragScrollStep(clientY - rect.top, rect.height)
    if (step === 0) continue
    const next = Math.max(0, Math.min(room, node.scrollTop + step))
    if (next === node.scrollTop) continue
    node.scrollTop = next
    return
  }
}

/**
 * Keep `scrollDragPointerIntoView` running while a row drag is active. The
 * pointer comes from `dragover`; applying its step on animation frames keeps
 * the travel smooth even though those events are sparse.
 * @param active - whether a row or header drag is in flight.
 */
export function useDragAutoScroll(active: boolean): void {
  useEffect(() => {
    if (!active) return
    let target: EventTarget | null = null
    let pointerY = 0
    let frame = 0
    let running = false
    const step = (): void => {
      if (!running) return
      scrollDragPointerIntoView(target, pointerY)
      frame = requestAnimationFrame(step)
    }
    const onDragOver = (event: DragEvent): void => {
      target = event.target
      pointerY = event.clientY
      if (running) return
      running = true
      frame = requestAnimationFrame(step)
    }
    const stop = (): void => {
      running = false
      cancelAnimationFrame(frame)
      frame = 0
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', stop, true)
    window.addEventListener('dragend', stop, true)
    return () => {
      stop()
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', stop, true)
      window.removeEventListener('dragend', stop, true)
    }
  }, [active])
}

/**
 * Resolve whether a drag pointer lies in the top or bottom half of a group wrapper.
 * @param e - drag event carrying clientY and currentTarget.
 * @returns `'before'` for the upper half, `'after'` for the lower half.
 */
export function workspaceGroupHalf(e: { clientY: number; currentTarget: HTMLElement }): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect()
  return e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
}
