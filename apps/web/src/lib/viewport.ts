/**
 * The part of the screen a person can see, for phones and mobile web views
 * (docs/design/umbrella/phone.md, "Keyboard").
 *
 * On iOS the on-screen keyboard does not shrink the page: `100%`, `100vh` and
 * `100dvh` keep the full height and Safari pans the page up under the
 * keyboard, so a composer pinned to the bottom slides out of view and the
 * header scrolls off the top. Android Chrome shrinks the page only when the
 * viewport meta asks for `interactive-widget=resizes-content`, and web views
 * differ again. The visual viewport is the one measure every engine agrees
 * on, so it becomes three properties on the root element:
 *
 * - `--app-height`: the visible height, in px. `styles/phone.css` sizes the
 *   body to it, so the composer always sits right above the keyboard.
 * - `--vv-top`: how far the browser panned the page down to show a field.
 *   The body moves by the same amount, so the header stays on screen.
 * - `data-keyboard="open"` while the keyboard (or any panel the browser draws
 *   over the bottom of the page) takes more than a fifth of the height.
 */

/** The bits of `window.visualViewport` this reads; a test passes its own. */
export interface ViewportSource {
  readonly height: number
  readonly offsetTop: number
  /** Pinch zoom; above 1 the person is looking closer and nothing should move. */
  readonly scale?: number
  addEventListener(type: 'resize' | 'scroll', listener: () => void): void
  removeEventListener(type: 'resize' | 'scroll', listener: () => void): void
}

export interface ViewportHost {
  readonly innerHeight: number
  addEventListener(type: 'resize' | 'orientationchange', listener: () => void): void
  removeEventListener(type: 'resize' | 'orientationchange', listener: () => void): void
  scrollTo(x: number, y: number): void
}

/** A keyboard is open once the visible part is this much shorter than the window. */
const KEYBOARD_SHARE = 0.2

/**
 * Keep the root element's `--app-height`, `--vv-top` and `data-keyboard` in
 * step with the visual viewport. Returns a function that stops and clears
 * them. Without a visual viewport (old engines, tests) it does nothing.
 */
export function trackViewport(
  root: HTMLElement,
  host: ViewportHost | undefined = typeof window === 'undefined' ? undefined : window,
  source: ViewportSource | null | undefined = typeof window === 'undefined' ? undefined : window.visualViewport,
): () => void {
  if (!host || !source) return () => {}
  let frame: number | undefined
  const apply = () => {
    frame = undefined
    // While someone pinch-zooms, the visible part is a window onto the page, not a smaller page.
    if ((source.scale ?? 1) > 1.01) return
    const height = Math.round(source.height)
    // Safari pans by a fraction of a pixel while it settles; ignore what no one can see.
    const top = Math.max(0, Math.round(source.offsetTop))
    root.style.setProperty('--app-height', `${height}px`)
    root.style.setProperty('--vv-top', `${top}px`)
    const keyboard = host.innerHeight - height > host.innerHeight * KEYBOARD_SHARE
    if (keyboard) root.dataset.keyboard = 'open'
    else delete root.dataset.keyboard
    // The page itself never scrolls: only the panels inside it do. A browser that scrolled the
    // document to reveal a field is put back, and `--vv-top` covers whatever pan remains.
    host.scrollTo(0, 0)
  }
  const schedule = () => {
    if (frame !== undefined) return
    if (typeof requestAnimationFrame !== 'function') return apply()
    let ran = false
    const id = requestAnimationFrame(() => { ran = true; apply() })
    // A frame that ran at once (a test's stub) must not leave the next event waiting on it.
    if (!ran) frame = id
  }
  apply()
  source.addEventListener('resize', schedule)
  source.addEventListener('scroll', schedule)
  host.addEventListener('resize', schedule)
  host.addEventListener('orientationchange', schedule)
  return () => {
    if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    source.removeEventListener('resize', schedule)
    source.removeEventListener('scroll', schedule)
    host.removeEventListener('resize', schedule)
    host.removeEventListener('orientationchange', schedule)
    root.style.removeProperty('--app-height')
    root.style.removeProperty('--vv-top')
    delete root.dataset.keyboard
  }
}

/**
 * Where `position: fixed` measures from. On a phone the body carries a transform (phone.css), so it
 * is the containing block of every fixed layer and may sit `--vv-top` below the window's top while
 * the keyboard is up. A popup placed at a control's `getBoundingClientRect()` subtracts this.
 */
export function fixedOrigin(): { x: number; y: number } {
  if (typeof document === 'undefined' || !document.body) return { x: 0, y: 0 }
  if (getComputedStyle(document.body).transform === 'none') return { x: 0, y: 0 }
  const box = document.body.getBoundingClientRect()
  return { x: box.left, y: box.top }
}

/** Matches `SHEET_QUERY` in `components/Menu.tsx` and `@media (max-width: 860px)` in `phone.css`. */
export function isPhoneViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 860px)').matches
}
