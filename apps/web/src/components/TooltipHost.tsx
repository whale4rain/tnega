import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { fixedOrigin } from '../lib/viewport'

/** How long a pointer rests on a control before its tooltip shows (controls.md). */
export const TOOLTIP_DELAY_MS = 500

/** Keep the tooltip this far from the window's edges and from its control. */
const EDGE = 8
const GAP = 6

interface Tip {
  text: string
  /** Where the control is, in viewport coordinates. */
  rect: { left: number; right: number; top: number; bottom: number }
}

/** The element a pointer or focus is on whose tooltip we would show: a control with a title. */
function tipTarget(node: EventTarget | null): HTMLElement | undefined {
  if (!(node instanceof Element)) return undefined
  const element = node.closest<HTMLElement>('[title], [data-tip]')
  if (!element || element.closest('.tooltip')) return undefined
  // Only controls: a long title on a block of text (a file path, a full message) stays native.
  if (!element.matches('button, a[href], [role="button"], [role="tab"], [role="radio"], [role="menuitem"], [role="option"], summary')) return undefined
  return element
}

/**
 * Moves `title` aside while the ink tooltip shows, so the browser's own does not show as well. A
 * control whose only name was its title keeps that name as an `aria-label` meanwhile, so a screen
 * reader on the focused control still hears it.
 */
function borrowTitle(element: HTMLElement): string {
  const title = element.getAttribute('title')
  if (title) {
    element.dataset.tip = title
    element.removeAttribute('title')
    const named = element.hasAttribute('aria-label') || element.hasAttribute('aria-labelledby') || Boolean(element.textContent?.trim())
    if (!named) {
      element.setAttribute('aria-label', title)
      element.dataset.tipLabel = ''
    }
  }
  return element.dataset.tip ?? ''
}

function returnTitle(element: HTMLElement): void {
  const tip = element.dataset.tip
  if (tip === undefined) return
  element.setAttribute('title', tip)
  delete element.dataset.tip
  if (element.dataset.tipLabel !== undefined) {
    element.removeAttribute('aria-label')
    delete element.dataset.tipLabel
  }
}

/**
 * One tooltip for the whole app (controls.md, Tooltips): an ink pill under the control, shown after
 * a 500 ms rest of a mouse or when a control gets keyboard focus, and gone on press, scroll or Esc.
 * Every control keeps its plain `title`; this reads it, so no call site changes. Touch shows none:
 * a tap is a press, and a press hides tips.
 */
export function TooltipHost() {
  const [tip, setTip] = useState<Tip>()
  const current = useRef<HTMLElement | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const keyboard = useRef(false)

  useEffect(() => {
    const clear = () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = undefined
      if (current.current) returnTitle(current.current)
      current.current = undefined
      setTip(undefined)
    }
    const show = (element: HTMLElement) => {
      const text = borrowTitle(element)
      if (!text || !element.isConnected) return
      const box = element.getBoundingClientRect()
      setTip({ text, rect: { left: box.left, right: box.right, top: box.top, bottom: box.bottom } })
    }
    const arm = (element: HTMLElement, delay: number) => {
      if (current.current === element) return
      clear()
      current.current = element
      // Take the title now: a native tooltip would otherwise appear before ours.
      borrowTitle(element)
      timer.current = setTimeout(() => show(element), delay)
    }
    const onOver = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return
      const element = tipTarget(event.target)
      if (element) arm(element, TOOLTIP_DELAY_MS)
      else if (current.current && !current.current.contains(event.target as Node)) clear()
    }
    const onOut = (event: PointerEvent) => {
      if (!current.current) return
      const to = event.relatedTarget
      if (!(to instanceof Node) || !current.current.contains(to)) clear()
    }
    const onKey = (event: KeyboardEvent) => {
      // Only keys that move focus make a focused control show its tip; a shortcut does not.
      keyboard.current = event.key === 'Tab' || event.key.startsWith('Arrow')
      if (event.key === 'Escape') clear()
    }
    const onFocus = (event: FocusEvent) => {
      const element = tipTarget(event.target)
      // Only focus a person moved with the keyboard: not focus a script put back after a dialog.
      if (element && keyboard.current) arm(element, 0)
    }
    const onBlur = (event: FocusEvent) => {
      if (current.current && event.target === current.current) clear()
    }
    const onPress = () => {
      keyboard.current = false
      clear()
    }
    document.addEventListener('pointerover', onOver, true)
    document.addEventListener('pointerout', onOut, true)
    document.addEventListener('pointerdown', onPress, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('focusin', onFocus, true)
    document.addEventListener('focusout', onBlur, true)
    window.addEventListener('scroll', clear, true)
    window.addEventListener('blur', clear)
    return () => {
      document.removeEventListener('pointerover', onOver, true)
      document.removeEventListener('pointerout', onOut, true)
      document.removeEventListener('pointerdown', onPress, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('focusin', onFocus, true)
      document.removeEventListener('focusout', onBlur, true)
      window.removeEventListener('scroll', clear, true)
      window.removeEventListener('blur', clear)
      clear()
    }
  }, [])

  return tip ? createPortal(<TooltipBubble tip={tip} />, document.body) : null
}

/** The pill itself, placed under its control (above it if there is no room) and kept on screen. */
function TooltipBubble({ tip }: { tip: Tip }) {
  const bubble = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number }>()
  useEffect(() => {
    const box = bubble.current?.getBoundingClientRect()
    if (!box) return
    const center = (tip.rect.left + tip.rect.right) / 2
    const left = Math.min(Math.max(EDGE, center - box.width / 2), window.innerWidth - EDGE - box.width)
    const below = tip.rect.bottom + GAP
    const top = below + box.height > window.innerHeight - EDGE ? tip.rect.top - GAP - box.height : below
    const origin = fixedOrigin()
    setPlace({ left: Math.round(left - origin.x), top: Math.round(top - origin.y) })
  }, [tip])
  return (
    <div
      ref={bubble}
      className="tooltip"
      role="tooltip"
      style={place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: 'hidden' }}
    >
      {tip.text}
    </div>
  )
}
