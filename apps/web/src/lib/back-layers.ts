import { useEffect, useRef } from 'react'

/**
 * The phone's Back gesture closes what is on top (docs/design/umbrella/phone.md, "Back").
 *
 * The app keeps its place in the URL hash with `replaceState`, so moving between sessions adds no
 * history, and without this a Back on Android, or a swipe from the edge on iOS, would leave the
 * app with a sheet still open. Each open layer (a dialog, a menu sheet, the sidebar, the
 * Workbench sheet) registers here; while any is open, one extra history entry sits on top, and a
 * Back pops it and closes the top layer instead of leaving the page.
 *
 * Closing a layer any other way (its close button, the scrim, choosing) takes the extra entry
 * back off, and puts back the URL the app moved to meanwhile, so the next Back still leaves.
 */

interface Layer {
  id: number
  close: () => void
}

const GUARD = 'tnegaBack'
const layers: Layer[] = []
let nextId = 1
let listening = false
/** Set while we step back ourselves, so our own popstate closes nothing. */
let stepping: { url: string } | undefined

function hasGuard(): boolean {
  const state: unknown = history.state
  return typeof state === 'object' && state !== null && GUARD in state
}

function pushGuard() {
  // While our own step back is under way the guard still looks present; the step re-adds it.
  if (stepping) return
  if (!hasGuard()) history.pushState({ [GUARD]: true }, '', location.href)
}

function onPopState() {
  if (stepping) {
    // Our own step back: the entry under the guard may hold an older hash. Put back the one the
    // app had moved to, before its hashchange listener reads it.
    const { url } = stepping
    stepping = undefined
    if (location.href !== url) history.replaceState(history.state, '', url)
    // A layer opened while we stepped (React mounts effects twice in development) needs its guard.
    if (layers.length > 0) pushGuard()
    return
  }
  const top = layers.pop()
  if (!top) return
  if (layers.length > 0) pushGuard()
  top.close()
}

function listen() {
  if (listening) return
  listening = true
  window.addEventListener('popstate', onPopState)
}

/** Open a layer; returns how to remove it when it closed some other way. */
export function openLayer(close: () => void): () => void {
  listen()
  const layer: Layer = { id: nextId++, close }
  layers.push(layer)
  pushGuard()
  return () => {
    const index = layers.findIndex(entry => entry.id === layer.id)
    // Already taken off by a Back: nothing to undo.
    if (index < 0) return
    layers.splice(index, 1)
    if (layers.length === 0 && hasGuard()) {
      stepping = { url: location.href }
      history.back()
    }
  }
}

/** For tests: forget every layer and the listener. */
export function resetLayers() {
  layers.length = 0
  stepping = undefined
  if (listening) window.removeEventListener('popstate', onPopState)
  listening = false
}

/**
 * While `open` (and `enabled`, which callers set to the phone query), Back calls `close`.
 * `close` may change between renders; the latest one is called.
 */
export function useBackLayer(open: boolean, close: () => void, enabled = true) {
  const closeRef = useRef(close)
  closeRef.current = close
  const active = open && enabled
  useEffect(() => {
    if (!active) return
    return openLayer(() => closeRef.current())
  }, [active])
}
