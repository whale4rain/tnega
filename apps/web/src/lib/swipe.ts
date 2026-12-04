import { useEffect, useRef, type RefObject } from 'react'

/**
 * Drag a sheet away to close it (docs/design/umbrella/phone.md, "Back"): the Workbench sheet down
 * by its top edge, the sidebar to the left. The sheet follows the finger; let go past a third of
 * its size, or with a flick, and it closes, otherwise it springs back. Touch only: a mouse keeps
 * its click and text selection.
 */

export interface SwipeOptions {
  /** `down` for a sheet from the bottom, `left` for one from the left edge. */
  direction: 'down' | 'left'
  /** For `down`: a drag starts only this many px from the sheet's top (the grab handle and tabs). */
  zone?: number
  enabled: boolean
  onClose: () => void
}

/** How far, as a share of the sheet, a slow drag must go to close it. */
const CLOSE_SHARE = 1 / 3
/** A flick this fast (px per ms) closes from any distance. */
const FLICK = 0.5
/** Movement before we decide whether a touch is a swipe or a scroll. */
const SLOP = 8

/** Whether a drag that ended at `distance` of a sheet `size`, at `speed`, closes it. */
export function swipeCloses(distance: number, size: number, speed: number): boolean {
  if (distance <= 0) return false
  return distance > size * CLOSE_SHARE || speed > FLICK
}

export function useSwipeClose(ref: RefObject<HTMLElement | null>, { direction, zone, enabled, onClose }: SwipeOptions) {
  // Callers pass an inline close; a re-render mid-drag must not drop the drag.
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const sheet = ref.current
    if (!sheet || !enabled) return
    // Touch events, not pointer events: a pointer is cancelled the moment the browser starts a
    // scroll, while a touch can still be claimed (preventDefault) once it turns out to be a swipe.
    let start: { x: number; y: number; t: number; id: number } | undefined
    let dragging = false
    let distance = 0
    const reset = () => {
      sheet.style.removeProperty('transform')
      sheet.style.removeProperty('transition')
      start = undefined
      dragging = false
      distance = 0
    }
    const find = (list: TouchList) => [...list].find(touch => touch.identifier === start?.id)
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!touch || event.touches.length > 1) { reset(); return }
      if (direction === 'down' && zone !== undefined && touch.clientY - sheet.getBoundingClientRect().top > zone) return
      start = { x: touch.clientX, y: touch.clientY, t: event.timeStamp, id: touch.identifier }
    }
    const onMove = (event: TouchEvent) => {
      const touch = start && find(event.changedTouches)
      if (!start || !touch) return
      const dx = touch.clientX - start.x
      const dy = touch.clientY - start.y
      const along = direction === 'down' ? dy : -dx
      const across = direction === 'down' ? dx : dy
      if (!dragging) {
        if (Math.abs(along) < SLOP && Math.abs(across) < SLOP) return
        // Sideways or the wrong way: a scroll, a tab strip or a text selection. Leave it alone.
        if (along <= 0 || Math.abs(across) > Math.abs(along)) { start = undefined; return }
        dragging = true
        sheet.style.transition = 'none'
      }
      // The swipe owns this touch now: nothing under the finger scrolls along with it.
      if (event.cancelable) event.preventDefault()
      distance = Math.max(0, along)
      sheet.style.transform = direction === 'down' ? `translateY(${distance}px)` : `translateX(${-distance}px)`
    }
    const onEnd = (event: TouchEvent) => {
      if (!start || !find(event.changedTouches)) return
      if (!dragging) { start = undefined; return }
      const size = direction === 'down' ? sheet.offsetHeight : sheet.offsetWidth
      const speed = distance / Math.max(1, event.timeStamp - start.t)
      const close = swipeCloses(distance, size, speed)
      reset()
      if (close) closeRef.current()
    }
    sheet.addEventListener('touchstart', onStart, { passive: true })
    sheet.addEventListener('touchmove', onMove, { passive: false })
    sheet.addEventListener('touchend', onEnd)
    sheet.addEventListener('touchcancel', reset)
    return () => {
      sheet.removeEventListener('touchstart', onStart)
      sheet.removeEventListener('touchmove', onMove)
      sheet.removeEventListener('touchend', onEnd)
      sheet.removeEventListener('touchcancel', reset)
      reset()
    }
  }, [ref, direction, zone, enabled])
}
