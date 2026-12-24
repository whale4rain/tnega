import { ArrowUp, ChevronDown, ChevronRight, Check } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { insertIntoComposer } from '../lib/browser-live'
import { useStoredState } from '../lib/hooks'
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

/** Words in these parts of the chat can be asked about: the agent's answers and your own messages. */
const ASKABLE = '.agent-body, .user-bubble'
const HIGHLIGHT = 'tnega-ask'
const BOX_WIDTH = 340
const EDGE = 8

interface Picked {
  range: Range
  text: string
}

const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)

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

/** Where the box goes: above the end of the selection, inside the window, below when there is no room above. */
function place(range: Range, height: number): { left: number; top: number } {
  const rects = Array.from(range.getClientRects())
  const last = rects.at(-1) ?? range.getBoundingClientRect()
  const first = rects[0] ?? last
  const width = Math.min(BOX_WIDTH, window.innerWidth - EDGE * 2)
  const left = Math.min(Math.max(EDGE, last.right - width / 2), window.innerWidth - width - EDGE)
  const above = first.top - height - 8
  const top = above >= EDGE ? above : Math.min(last.bottom + 8, window.innerHeight - height - EDGE)
  return { left, top }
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
  const [position, setPosition] = useState<{ left: number; top: number }>()
  const layer = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)

  const close = useCallback(() => {
    setPicked(undefined)
    setOpen(false)
    setQuestion('')
    setMenu('closed')
  }, [])

  // A finished selection (mouse up, or a key that moved it) offers the Ask button.
  useEffect(() => {
    const element = scope.current
    if (!element) return
    const check = () => {
      if (open) return
      // Read once the browser has settled the selection for this click.
      requestAnimationFrame(() => setPicked(scope.current ? currentPick(scope.current) : undefined))
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.shiftKey || event.key === 'Escape') check()
    }
    element.addEventListener('mouseup', check)
    element.addEventListener('keyup', onKey)
    return () => {
      element.removeEventListener('mouseup', check)
      element.removeEventListener('keyup', onKey)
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

  // Clicking elsewhere or Escape closes it.
  useEffect(() => {
    if (!picked) return
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && layer.current?.contains(event.target)) return
      if (open) close()
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (menu !== 'closed') {
        setMenu('closed')
        input.current?.focus()
      } else close()
      event.stopPropagation()
    }
    document.addEventListener('pointerdown', onPointer, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onPointer, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [picked, open, menu, close])

  // Follow the words while the chat scrolls or the window changes size.
  useLayoutEffect(() => {
    if (!picked) return
    const update = () => setPosition(place(picked.range, layer.current?.offsetHeight ?? 40))
    update()
    const scroller = scope.current
    scroller?.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      scroller?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [picked, open, scope])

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
    close()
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
              onClick={() => setOpen(true)}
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
                  <div className="menu-popover align-end side-bottom selection-ask-menu" role="menu" aria-label={menu === 'default' ? 'Default action' : 'Send options'}>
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
