import { Check, ChevronDown } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useDismiss } from '../lib/hooks'
import { useMediaQuery } from '../lib/panels'
import { useBackLayer } from '../lib/back-layers'

/** At or below this width every menu opens as a sheet from the bottom edge (phone.md). */
export const SHEET_QUERY = '(max-width: 860px)'

/** Keep a free-floating popover this far from the window's edges. */
const EDGE = 8

/**
 * Where a popover goes once it is on screen: it flips to the other side of its trigger when the
 * chosen side has no room, and slides along it to stay inside the window. Measured before paint,
 * so it never flashes in the wrong place.
 */
function usePlacement(open: boolean, popover: RefObject<HTMLDivElement | null>, side: 'top' | 'bottom', sheet: boolean): 'top' | 'bottom' {
  const [placed, setPlaced] = useState(side)
  useLayoutEffect(() => {
    const element = popover.current
    if (!open || sheet || !element) {
      setPlaced(side)
      return
    }
    element.style.translate = ''
    const anchor = element.parentElement?.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    if (anchor) {
      const above = anchor.top - EDGE
      const below = window.innerHeight - anchor.bottom - EDGE
      const want = side === 'top' ? above : below
      if (box.height > want && (side === 'top' ? below : above) > want) setPlaced(side === 'top' ? 'bottom' : 'top')
      else setPlaced(side)
    }
    const shift = box.left < EDGE ? EDGE - box.left : box.right > window.innerWidth - EDGE ? window.innerWidth - EDGE - box.right : 0
    if (shift) element.style.translate = `${Math.round(shift)}px 0`
  }, [open, side, sheet, popover])
  return placed
}

/**
 * The floating part of every menu and choice. On a desktop it hangs from its trigger and stays in
 * the window; on a phone it becomes a sheet from the bottom over a scrim, titled with the menu's
 * name, with rows tall enough for a thumb. Either way it is the same list with the same keys.
 */
function Popover({ open, popover, side, align, className, role, label, onKeyDown, onClose, children }: {
  open: boolean
  popover: RefObject<HTMLDivElement | null>
  side: 'top' | 'bottom'
  align: 'start' | 'end'
  className?: string
  role: 'menu' | 'listbox' | 'group'
  label: string
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
  onClose: () => void
  children: ReactNode
}) {
  const sheet = useMediaQuery(SHEET_QUERY)
  const placed = usePlacement(open, popover, side, sheet)
  useBackLayer(open, onClose, sheet)
  if (!open) return null
  const list = (
    <div
      ref={popover}
      className={`menu-popover align-${align} side-${placed}${className ? ` ${className}` : ''}${sheet ? ' is-sheet' : ''}`}
      role={role}
      aria-label={label}
      onKeyDown={onKeyDown}
    >
      {/* A list of choices already names itself in its first heading; a menu of actions gets its name here. */}
      {sheet && role === 'menu' && <div className="menu-sheet-title" aria-hidden>{label}</div>}
      {children}
    </div>
  )
  if (!sheet) return list
  return createPortal(
    <div className="menu-sheet-layer">
      {/* Closes on the click, not the press: closing on the press took the scrim away under the finger,
          and the tap's click then landed on whatever was beneath it (a link in the transcript). */}
      <div className="menu-sheet-scrim" onPointerDown={event => event.preventDefault()} onClick={onClose} />
      {list}
    </div>,
    document.body,
  )
}

const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="option"]:not(:disabled), [role="radio"]:not(:disabled), button.menu-item:not(:disabled)'

/**
 * Keyboard for every popover list (controls.md): opening focuses the current or first item,
 * arrows and Home / End move, Enter picks (a native button), and closing returns focus to
 * the trigger.
 */
function useMenuKeys(open: boolean, popover: RefObject<HTMLDivElement | null>, trigger: RefObject<HTMLButtonElement | null>, close: () => void) {
  const wasOpen = useRef(false)
  useEffect(() => {
    if (open) {
      const items = popover.current ? [...popover.current.querySelectorAll<HTMLElement>(ITEM_SELECTOR)] : []
      const current = items.find(item => item.getAttribute('aria-selected') === 'true' || item.getAttribute('aria-checked') === 'true') ?? items[0]
      current?.focus({ preventScroll: true })
    } else if (wasOpen.current && popover.current === null) {
      const active = document.activeElement
      if (active === null || active === document.body) trigger.current?.focus({ preventScroll: true })
    }
    wasOpen.current = open
  }, [open])
  return (event: KeyboardEvent<HTMLDivElement>) => {
    // Tab leaves the list: it closes, and focus goes back to the trigger to move on from there.
    if (event.key === 'Tab') {
      event.preventDefault()
      close()
      trigger.current?.focus({ preventScroll: true })
      return
    }
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(ITEM_SELECTOR)]
    if (items.length === 0) return
    const index = items.findIndex(item => item === document.activeElement)
    // Typing a letter jumps to the next item that starts with it.
    if (event.key.length === 1 && /\S/.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const letter = event.key.toLowerCase()
      const label = (item: HTMLElement) => (item.querySelector('.menu-item-label')?.textContent ?? item.textContent ?? '').trim().toLowerCase()
      const match = [...items.slice(index + 1), ...items.slice(0, index + 1)].find(item => label(item).startsWith(letter))
      if (match) {
        event.preventDefault()
        match.focus()
      }
      return
    }
    const radios = document.activeElement instanceof HTMLElement
      ? [...(document.activeElement.closest('.menu-segments')?.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)') ?? [])]
      : []
    if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && radios.length > 1) {
      const radioIndex = radios.findIndex(item => item === document.activeElement)
      if (radioIndex >= 0) {
        event.preventDefault()
        const step = event.key === 'ArrowRight' ? 1 : -1
        radios[(radioIndex + step + radios.length) % radios.length]?.focus()
        return
      }
    }
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length
      : event.key === 'ArrowUp' ? (index <= 0 ? items.length - 1 : index - 1)
        : event.key === 'Home' ? 0
          : event.key === 'End' ? items.length - 1
            : undefined
    if (next === undefined) return
    event.preventDefault()
    items[next]?.focus()
  }
}

/** The chosen item in a list: a check at the end of the row (app.md, "Menus"). */
function ChosenMark({ chosen }: { chosen: boolean }) {
  return <span className="menu-check">{chosen && <Check size={15} strokeWidth={2} aria-hidden />}</span>
}

export interface MenuItem {
  key: string
  label: ReactNode
  hint?: ReactNode
  danger?: boolean
  disabled?: boolean
  onSelect: () => void
}

/** A trigger button with a floating list of actions. */
export function Menu({
  trigger,
  items,
  align = 'start',
  side = 'bottom',
  label,
  className,
}: {
  trigger: ReactNode
  items: Array<MenuItem | 'separator'>
  align?: 'start' | 'end'
  side?: 'top' | 'bottom'
  label: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useDismiss(open, root, () => setOpen(false), popover)
  const onKeyDown = useMenuKeys(open, popover, button, () => setOpen(false))
  return (
    <div className="menu-root" ref={root}>
      <button
        ref={button}
        type="button"
        className={className ?? 'icon-button'}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={event => {
          event.stopPropagation()
          setOpen(value => !value)
        }}
      >
        {trigger}
      </button>
      <Popover open={open} popover={popover} side={side} align={align} role="menu" label={label} onKeyDown={onKeyDown} onClose={() => setOpen(false)}>
          {items.map((item, index) => item === 'separator'
            ? <div key={`sep-${index}`} className="menu-separator" role="separator" />
            : (
              <button
                key={item.key}
                type="button"
                role="menuitem"
                className={`menu-item${item.danger ? ' danger' : ''}`}
                disabled={item.disabled}
                onClick={event => {
                  event.stopPropagation()
                  setOpen(false)
                  item.onSelect()
                }}
              >
                <span className="menu-item-label">{item.label}</span>
                {item.hint && <span className="menu-item-hint">{item.hint}</span>}
              </button>
            ))}
      </Popover>
    </div>
  )
}

export interface ChoiceOption<T extends string> {
  value: T
  label: string
  /** What the trigger shows when the full label is too long for it ("Effort" for "Default effort"). */
  short?: string
  description?: string
  tone?: 'danger'
}

/** A compact select rendered as a chip, used in the composer toolbar. */
export function Choice<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  side = 'top',
  align = 'start',
  plain = false,
}: {
  value: T
  options: ReadonlyArray<ChoiceOption<T>>
  onChange: (value: T) => void
  label: string
  disabled?: boolean
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  /** A quiet word with a caret and no icon (app.md: choices read as words, not tools). */
  plain?: boolean
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useDismiss(open, root, () => setOpen(false), popover)
  const onKeyDown = useMenuKeys(open, popover, button, () => setOpen(false))
  const current = options.find(option => option.value === value) ?? options[0]
  return (
    <div className="menu-root" ref={root}>
      <button
        ref={button}
        type="button"
        className={`${plain ? 'word-choice' : 'chip'}${current?.tone === 'danger' ? ' chip-danger' : ''}`}
        aria-label={`${label}: ${current?.label ?? ''}`}
        title={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(v => !v)}
      >
        <span>{current?.short ?? current?.label}</span>
        <ChevronDown size={12} className="chip-caret" />
      </button>
      <Popover open={open} popover={popover} side={side} align={align} className="menu-wide menu-scroll" role="listbox" label={label} onKeyDown={onKeyDown} onClose={() => setOpen(false)}>
          <div className="menu-heading">{label}</div>
          {options.map(option => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={`menu-item menu-option${option.tone === 'danger' ? ' danger' : ''}`}
              onClick={() => {
                setOpen(false)
                if (option.value !== value) onChange(option.value)
              }}
            >
              <span className="menu-option-text">
                <span className="menu-item-label">{option.label}</span>
                {option.description && <span className="menu-option-desc">{option.description}</span>}
              </span>
              <ChosenMark chosen={option.value === value} />
            </button>
          ))}
      </Popover>
    </div>
  )
}

export interface SectionItem {
  key: string
  label: string
  description?: string
  tone?: 'danger'
  selected: boolean
  select: () => void
}

export interface ChoiceSection {
  key: string
  /** Empty for a section that needs no heading (a plain list, as in the composer's menus). */
  label: string
  items: SectionItem[]
  /** `segments` lays the items out as one row of words (Thinking: Auto · Low · Medium · High). */
  layout?: 'segments'
}

/** Turns a typed option list into a section of a `SectionChoice`. */
export function choiceSection<T extends string>(
  key: string,
  label: string,
  options: ReadonlyArray<ChoiceOption<T>>,
  value: T,
  onChange: (value: T) => void,
): ChoiceSection {
  return {
    key,
    label,
    items: options.map(option => ({
      key: option.value,
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
      ...(option.tone ? { tone: option.tone } : {}),
      selected: option.value === value,
      select: () => { if (option.value !== value) onChange(option.value) },
    })),
  }
}

/**
 * One chip for several related settings: the chip shows a short summary and
 * the popover lists each setting as its own section.
 */
export function SectionChoice({
  label,
  summary,
  tone,
  sections,
  disabled,
  side = 'top',
  align = 'start',
  action,
  plain = false,
}: {
  label: string
  summary: string
  tone?: 'danger'
  sections: ChoiceSection[]
  disabled?: boolean
  side?: 'top' | 'bottom'
  align?: 'start' | 'end'
  action?: { label: string; onSelect: () => void }
  /** A quiet word with a caret and no icon. */
  plain?: boolean
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useDismiss(open, root, () => setOpen(false), popover)
  const onKeyDown = useMenuKeys(open, popover, button, () => setOpen(false))
  const hasSegments = sections.some(section => section.layout === 'segments')
  return (
    <div className="menu-root" ref={root}>
      <button
        ref={button}
        type="button"
        className={`${plain ? 'word-choice' : 'chip'}${tone === 'danger' ? ' chip-danger' : ''}`}
        aria-label={`${label}: ${summary}`}
        title={label}
        aria-haspopup={hasSegments ? undefined : 'listbox'}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(v => !v)}
      >
        <span>{summary}</span>
        <ChevronDown size={12} className="chip-caret" />
      </button>
      <Popover open={open} popover={popover} side={side} align={align} className="menu-wide menu-scroll" role={hasSegments ? 'group' : 'listbox'} label={label} onKeyDown={onKeyDown} onClose={() => setOpen(false)}>
          {sections.map((section, index) => (
            <div key={section.key} className="menu-section" role="group" aria-label={section.label || undefined}>
              {index > 0 && <div className="menu-separator" role="separator" />}
              {section.label && <div className="menu-heading">{section.label}</div>}
              {section.layout === 'segments' ? (
                <div className="menu-segments" role="radiogroup" aria-label={section.label || undefined}>
                  {section.items.map(item => (
                    <button
                      key={item.key}
                      type="button"
                      role="radio"
                      aria-checked={item.selected}
                      className="menu-segment"
                      onClick={() => {
                        setOpen(false)
                        item.select()
                      }}
                    >
                      <span className="menu-item-label">{item.label}</span>
                    </button>
                  ))}
                </div>
              ) : hasSegments ? (
                <div role="listbox" aria-label={section.label || label}>
                  {section.items.map(item => (
                    <button
                      key={item.key}
                      type="button"
                      role="option"
                      aria-selected={item.selected}
                      className={`menu-item menu-option${item.tone === 'danger' ? ' danger' : ''}`}
                      onClick={() => {
                        setOpen(false)
                        item.select()
                      }}
                    >
                      <span className="menu-option-text">
                        <span className="menu-item-label">{item.label}</span>
                        {item.description && <span className="menu-option-desc">{item.description}</span>}
                      </span>
                      <ChosenMark chosen={item.selected} />
                    </button>
                  ))}
                </div>
              ) : section.items.map(item => (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected={item.selected}
                  className={`menu-item menu-option${item.tone === 'danger' ? ' danger' : ''}`}
                  onClick={() => {
                    setOpen(false)
                    item.select()
                  }}
                >
                  <span className="menu-option-text">
                    <span className="menu-item-label">{item.label}</span>
                    {item.description && <span className="menu-option-desc">{item.description}</span>}
                  </span>
                  <ChosenMark chosen={item.selected} />
                </button>
              ))}
            </div>
          ))}
          {action && <><div className="menu-separator" role="separator" /><button type="button" className="menu-item" onClick={() => { setOpen(false); action.onSelect() }}>{action.label}</button></>}
      </Popover>
    </div>
  )
}
