// Press-and-hold detection for touch screens. Browsers don't agree on it:
// iOS Safari never fires contextmenu for a long press, Android fires it but
// may also start a scroll or a text selection. So the press is timed here.

export const LONG_PRESS_MS = 500
// A finger moving further than this is a drag or a scroll, not a press
const MOVE_TOLERANCE_PX = 10

/**
 * Call onPress(clientX, clientY) when a single finger is held still on el.
 * Mouse and pen are left alone: they have a real right-click.
 * The browser's own long-press menu, and Leaflet's, are suppressed on el.
 * Returns a function that removes the listeners.
 */
export function attachLongPress(el: HTMLElement, onPress: (clientX: number, clientY: number) => void): () => void {
  let timer: number | undefined
  let start: { x: number; y: number; id: number } | null = null
  let fired = false

  const cancel = () => {
    window.clearTimeout(timer)
    timer = undefined
    start = null
  }
  const fire = () => {
    if (!start) return
    const { x, y } = start
    cancel()
    fired = true
    navigator.vibrate?.(10)
    onPress(x, y)
  }

  const onDown = (e: PointerEvent) => {
    fired = false
    if (e.pointerType !== 'touch') return
    // A second finger means a pinch, not a press
    if (start) { cancel(); return }
    start = { x: e.clientX, y: e.clientY, id: e.pointerId }
    timer = window.setTimeout(fire, LONG_PRESS_MS)
  }
  const onMove = (e: PointerEvent) => {
    if (start && e.pointerId === start.id
      && Math.hypot(e.clientX - start.x, e.clientY - start.y) > MOVE_TOLERANCE_PX) cancel()
  }
  const onEnd = (e: PointerEvent) => {
    if (start && e.pointerId === start.id) cancel()
  }
  // Android's own long-press can beat the timer: show ours then. Either way,
  // stop the event reaching the browser's menu or other handlers on el.
  const onContextMenu = (e: Event) => {
    if (!start && !fired) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (start) fire()
  }

  el.addEventListener('pointerdown', onDown)
  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', onEnd)
  el.addEventListener('pointercancel', onEnd)
  el.addEventListener('contextmenu', onContextMenu, true)
  return () => {
    cancel()
    el.removeEventListener('pointerdown', onDown)
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', onEnd)
    el.removeEventListener('pointercancel', onEnd)
    el.removeEventListener('contextmenu', onContextMenu, true)
  }
}
