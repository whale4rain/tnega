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
/** The URL the app last set (it moves with `replaceState`, onto the guard entry while one is on top). */
let appUrl: string | undefined
/** history.length when the guard went on: a popstate that changed it was a link, not Back. */
let guardLength = 0

function hasGuard(): boolean {
  const state: unknown = history.state
  return typeof state === 'object' && state !== null && GUARD in state
}

function pushGuard() {
  // While our own step back is under way the guard still looks present; the step re-adds it.
  if (stepping) return
  if (!hasGuard()) history.pushState({ [GUARD]: true }, '', location.href)
  guardLength = history.length
  appUrl = location.href
}

/** The app moved to `url` in place (App's setHash). Back keeps it instead of the older entry's. */
export function noteAppUrl(url: string) {
  appUrl = url
}

/** Back over the guard lands on the entry below it, which may hold an older hash: put the app's back. */
function restoreAppUrl(url: string | undefined) {
  if (url && location.href !== url) history.replaceState(history.state, '', url)
}

function onPopState() {
  if (stepping) {
    // Our own step back. Do it before the app's hashchange listener reads the hash.
    const { url } = stepping
    stepping = undefined
    restoreAppUrl(url)
    // A layer opened while we stepped (React mounts effects twice in development) needs its guard.
    if (layers.length > 0) pushGuard()
    return
  }
  // A fragment link adds an entry; that is navigation inside the page, not Back.
  if (layers.length === 0 || history.length !== guardLength) return
  const url = appUrl ?? location.href
  restoreAppUrl(url)
  const top = layers[layers.length - 1]!
  // The layer stays until it really closes: a dialog may refuse (unsaved changes) and ask first.
  // Its guard goes back on now, and its own cleanup steps off it when it unmounts.
  pushGuard()
  top.close()
}

/** A link that moved the hash: that is where the app is now, and where Back's count starts. */
function onHashChange() {
  appUrl = location.href
  if (layers.length > 0) guardLength = history.length
}

function listen() {
  if (listening) return
  listening = true
  window.addEventListener('popstate', onPopState)
  window.addEventListener('hashchange', onHashChange)
}

/** Open a layer; returns how to remove it when it closed (by Back or any other way). */
export function openLayer(close: () => void): () => void {
  listen()
  const layer: Layer = { id: nextId++, close }
  layers.push(layer)
  pushGuard()
  return () => {
    const index = layers.findIndex(entry => entry.id === layer.id)
    if (index < 0) return
    layers.splice(index, 1)
    if (layers.length === 0 && hasGuard() && !stepping) {
      stepping = { url: appUrl ?? location.href }
      history.back()
    }
  }
}

/**
 * A reload with a sheet open leaves its guard entry as the current one; nothing is open now, so
 * step off it, keeping the URL, and the first Back leaves as it should.
 */
export function dropStaleGuard() {
  if (layers.length > 0 || !hasGuard() || stepping) return
  listen()
  stepping = { url: location.href }
  history.back()
}

/** For tests: forget every layer and the listener. */
export function resetLayers() {
  layers.length = 0
  stepping = undefined
  appUrl = undefined
  guardLength = 0
  if (listening) {
    window.removeEventListener('popstate', onPopState)
    window.removeEventListener('hashchange', onHashChange)
  }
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
