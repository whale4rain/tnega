import { ArrowUp, ChevronDown, ChevronRight, Check } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useBackLayer } from '../lib/back-layers'
import { insertIntoComposer } from '../lib/browser-live'
import { useStoredState } from '../lib/hooks'
import { isMac } from '../lib/panel-shortcuts'
import { useMediaQuery } from '../lib/panels'
import {
  ASK_ACTIONS,
  ASK_DEFAULT_KEY,
  ASK_LABELS,
  actionForKey,
  askable,
  canAsk,
  keyFor,
  quoteContext,
  type AskAction,
} from '../lib/selection-ask'
import { SHEET_QUERY } from './Menu'

/** Words in these parts of the chat can be asked about: the agent's answers and your own messages. */
const ASKABLE = '.agent-body, .user-bubble'
const OVERLAY_SELECTOR = '[role="dialog"], .search-window, .dialog-scrim, .voice-band'
const HIGHLIGHT = 'tnega-ask'
const BOX_WIDTH = 340
const EDGE = 8
const MENU_HEIGHT_ESTIMATE = 180
const SELECTION_DEBOUNCE_MS = 180

interface Picked {
  range: Range
  text: string
}

interface Placement {
  left: number
  top: number
  menuSide: 'top' | 'bottom'
}

const mac = isMac()

function insideAskable(node: Node | null, scope: HTMLElement): boolean {
  const element = node instanceof Element ? node : node?.parentElement
  const part = element?.closest(ASKABLE)
  return Boolean(part && scope.contains(part))
}

/** The selection in `scope`, when it is words in a reply or a message. */
function currentPick(scope: HTMLElement): Picked | undefined {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined
  if (!insideAskable(selection.anchorNode, scope) || !insideAskable(selection.focusNode, scope)) return undefined
  const text = selection.toString()
  if (!askable(text)) return undefined
  return { range: selection.getRangeAt(0).cloneRange(), text }
}

/** Keep the asked-about words marked while the box has focus (the selection itself moves to the box). */
function useQuoteHighlight(range: Range | undefined): void {
  useEffect(() => {
    if (!range || typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return
    CSS.highlights.set(HIGHLIGHT, new Highlight(range))
    return () => {
      CSS.highlights.delete(HIGHLIGHT)
    }
  }, [range])
}

/**
 * Where the box goes: above the end of the selection, inside the window and above the composer
 * dock, or below when there is no room above. Returns undefined when the range has no visible rects.
 */
function place(range: Range, height: number): Placement | undefined {
  const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 || rect.height > 0)
  if (rects.length === 0) return undefined
  const last = rects.at(-1)!
  const first = rects[0]!
  const dock = document.querySelector('.conv-dock')
  const bottomInset = dock ? Math.max(0, window.innerHeight - dock.getBoundingClientRect().top) : 0
  const maxBottom = Math.max(EDGE + height, window.innerHeight - bottomInset - EDGE)
  const width = Math.min(BOX_WIDTH, window.innerWidth - EDGE * 2)
  const left = Math.min(Math.max(EDGE, last.right - width / 2), window.innerWidth - width - EDGE)
  const above = first.top - height - 8
  const placedAbove = above >= EDGE
  const top = placedAbove ? above : Math.min(last.bottom + 8, maxBottom - height)
  const spaceAbove = top - EDGE
  const spaceBelow = maxBottom - (top + height)
  const menuSide: 'top' | 'bottom' = placedAbove
    ? (spaceAbove >= MENU_HEIGHT_ESTIMATE || spaceAbove >= spaceBelow ? 'top' : 'bottom')
    : (spaceBelow >= MENU_HEIGHT_ESTIMATE || spaceBelow >= spaceAbove ? 'bottom' : 'top')
  return { left, top, menuSide }
}

/**
 * Select words in the chat and ask about them (docs/design/app.md, "Ask about a selection"): an
 * "Ask" button appears at the selection; it opens a small box whose question goes to the composer
 * with the quote as a context chip ("Add to message") or is sent at once ("Send now").
 */
export function SelectionAsk({ scope }: { scope: RefObject<HTMLElement | null> }) {
  const [picked, setPicked] = useState<Picked>()
  const [open, setOpen] = useState(false)
  const [question, setQuestion] = useState('')
  const [menu, setMenu] = useState<'closed' | 'actions' | 'default'>('closed')
  const [defaultAction, setDefaultAction] = useStoredState<AskAction>(ASK_DEFAULT_KEY, 'add', ASK_ACTIONS)
  const [position, setPosition] = useState<Placement>()
  const layer = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const sheets = useMediaQuery(SHEET_QUERY)

  const close = useCallback((restoreFocus = false) => {
    setPicked(undefined)
    setOpen(false)
    setQuestion('')
    setMenu('closed')
    setPosition(undefined)
    if (restoreFocus) {
      const target = previousFocus.current
      previousFocus.current = null
      if (target && target.isConnected && !layer.current?.contains(target)) target.focus()
    } else {
      previousFocus.current = null
    }
  }, [])

  useBackLayer(open, () => close(true), sheets)

  // A finished selection (mouse, touch, or keyboard) offers the Ask button.
  useEffect(() => {
    const element = scope.current
    if (!element) return
    let raf = 0
    let debounce = 0
    const check = () => {
      if (open) return
      cancelAnimationFrame(raf)
      // Read once the browser has settled the selection for this gesture.
      raf = requestAnimationFrame(() => setPicked(scope.current ? currentPick(scope.current) : undefined))
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.shiftKey || event.key === 'Escape') check()
    }
    const onSelectionChange = () => {
      if (open) return
      clearTimeout(debounce)
      debounce = window.setTimeout(check, SELECTION_DEBOUNCE_MS)
    }
    element.addEventListener('mouseup', check)
    element.addEventListener('touchend', check, { passive: true })
    element.addEventListener('keyup', onKey)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(debounce)
      element.removeEventListener('mouseup', check)
      element.removeEventListener('touchend', check)
      element.removeEventListener('keyup', onKey)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [scope, open])

  // Clearing the selection takes the Ask button away; the open box stays until it is done.
  useEffect(() => {
    if (!picked || open) return
    const onChange = () => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) setPicked(undefined)
    }
    document.addEventListener('selectionchange', onChange)
    return () => document.removeEventListener('selectionchange', onChange)
  }, [picked, open])

  // Clicking elsewhere or Escape (bubble phase, yielding to modals above) closes it.
  useEffect(() => {
    if (!picked) return
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && layer.current?.contains(event.target)) return
      if (open) close(false)
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (document.querySelector(OVERLAY_SELECTOR)) return
      if (menu !== 'closed') {
        setMenu('closed')
        input.current?.focus()
      } else {
        close(true)
      }
      event.stopPropagation()
    }
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [picked, open, menu, close])

  // Follow the words while the chat scrolls or the window changes size (rAF-throttled).
  useLayoutEffect(() => {
    if (!picked) return
    let raf = 0
    const measure = () => {
      raf = 0
      const next = place(picked.range, layer.current?.offsetHeight ?? 40)
      if (!next) {
        close(false)
        return
      }
      setPosition(next)
    }
    const schedule = () => {
      if (raf !== 0) return
      raf = requestAnimationFrame(measure)
    }
    measure()
    const scroller = scope.current
    scroller?.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      if (raf !== 0) cancelAnimationFrame(raf)
      scroller?.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [picked, open, scope, close])

  useQuoteHighlight(open ? picked?.range : undefined)

  useEffect(() => {
    if (open) input.current?.focus()
  }, [open])

  if (!picked || !position) return null

  const run = (action: AskAction) => {
    if (!canAsk(action, question)) return
    const ask = question.trim()
    insertIntoComposer({ context: quoteContext(picked.text), ...(ask ? { text: ask } : {}), ...(action === 'send' ? { send: true } : {}) })
    window.getSelection()?.removeAllRanges()
    close(false)
  }

  const onInputKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    run(actionForKey(defaultAction, event.ctrlKey || event.metaKey))
  }

  const style = { left: position.left, top: position.top, width: open ? Math.min(BOX_WIDTH, window.innerWidth - EDGE * 2) : undefined }

  return createPortal(
    <div ref={layer} className={`selection-ask${open ? ' is-open' : ''}`} style={style}>
      {!open
        ? (
            <button
              type="button"
              className="selection-ask-start"
              // Pressing must not clear the selection before the click lands.
              onMouseDown={event => event.preventDefault()}
              onClick={() => {
                previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
                setOpen(true)
              }}
            >
              Ask tnega
            </button>
          )
        : (
            <div className="selection-ask-box">
              <textarea
                ref={input}
                className="selection-ask-input"
                rows={1}
                value={question}
                placeholder="Ask about this…"
                aria-label="Ask about the selected words"
                onChange={event => setQuestion(event.target.value)}
                onKeyDown={onInputKey}
              />
              <div className="menu-root">
                <button
                  type="button"
                  className="selection-ask-more"
                  aria-label="Send options"
                  aria-haspopup="menu"
                  aria-expanded={menu !== 'closed'}
                  onClick={() => setMenu(current => (current === 'closed' ? 'actions' : 'closed'))}
                >
                  <ChevronDown size={15} strokeWidth={2.2} aria-hidden />
                </button>
                {menu !== 'closed' && (
                  <div className={`menu-popover align-end side-${position.menuSide} selection-ask-menu`} role="menu" aria-label={menu === 'default' ? 'Default action' : 'Send options'}>
                    {menu === 'actions'
                      ? (<>
                          {ASK_ACTIONS.map(action => (
                            <button key={action} type="button" role="menuitem" className="menu-item" disabled={!canAsk(action, question)} onClick={() => run(action)}>
                              <span className="selection-ask-label">{ASK_LABELS[action]}</span>
                              <kbd className="selection-ask-key">{keyFor(action, defaultAction, mac)}</kbd>
                            </button>
                          ))}
                          <div className="menu-separator" role="separator" />
                          <button type="button" role="menuitem" className="menu-item" aria-label={`Default: ${ASK_LABELS[defaultAction]}`} onClick={() => setMenu('default')}>
                            <span className="selection-ask-label">Default</span>
                            <span className="selection-ask-key">{ASK_LABELS[defaultAction]}</span>
                            <ChevronRight size={14} aria-hidden />
                          </button>
                        </>)
                      : ASK_ACTIONS.map(action => (
                          <button
                            key={action}
                            type="button"
                            role="menuitemradio"
                            aria-checked={action === defaultAction}
                            className="menu-item"
                            onClick={() => {
                              setDefaultAction(action)
                              setMenu('actions')
                            }}
                          >
                            <span className="selection-ask-label">{ASK_LABELS[action]}</span>
                            {action === defaultAction && <Check size={14} aria-hidden />}
                          </button>
                        ))}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="send-button selection-ask-send"
                aria-label={ASK_LABELS[defaultAction]}
                title={`${ASK_LABELS[defaultAction]} (Enter)`}
                disabled={!canAsk(defaultAction, question)}
                onClick={() => run(defaultAction)}
              >
                <ArrowUp size={16} strokeWidth={2.4} aria-hidden />
              </button>
            </div>
          )}
    </div>,
    document.body,
  )
}
