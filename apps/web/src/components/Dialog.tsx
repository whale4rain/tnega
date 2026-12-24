import { X } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useBackLayer } from '../lib/back-layers'
import { useMediaQuery } from '../lib/panels'
import { SHEET_QUERY } from './Menu'

/** Open dialogs, outermost first: only the last answers Escape and keeps Tab inside it. */
const open: Array<{ panel: HTMLElement; tick: number }> = []
/**
 * Dialogs that mount in the same commit share a tick. React runs a child's effect before its
 * parent's, so a dialog that finds others from its own tick is their parent and goes under them.
 */
let tick = 0
let ticking = false
function currentTick(): number {
  if (!ticking) {
    ticking = true
    queueMicrotask(() => { tick++; ticking = false })
  }
  return tick
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

/** Tab and Shift+Tab go round the dialog's own controls instead of leaving it for the page behind. */
function trapTab(event: KeyboardEvent, panel: HTMLElement) {
  const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(item => !item.closest('[inert], [hidden]'))
  if (items.length === 0) {
    event.preventDefault()
    return
  }
  const first = items[0]!
  const last = items[items.length - 1]!
  const active = document.activeElement
  if (event.shiftKey && (active === first || !panel.contains(active))) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
    event.preventDefault()
    first.focus()
  }
}

export function Dialog({
  title,
  description,
  onClose,
  children,
  footer,
  actions,
  icon,
  className,
  width = 520,
  header = true,
  closeButton = true,
}: {
  title: string
  description?: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  /** Buttons that act on the whole dialog's content, beside Close. */
  actions?: ReactNode
  /** A glyph before the title, for dialogs that show one object. */
  icon?: ReactNode
  className?: string
  width?: number
  /** False for a dialog that lays out its own title (Settings puts it atop its nav); Close still floats top right. */
  header?: boolean
  closeButton?: boolean
}) {
  const panel = useRef<HTMLDivElement>(null)
  // Keep Escape current without re-running the mount focus effect when callers pass an inline onClose.
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  // On a phone a dialog is a sheet, and Back closes it as it closes any sheet.
  useBackLayer(true, () => closeRef.current(), useMediaQuery(SHEET_QUERY))
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const self = panel.current
    const now = currentTick()
    const children = open.findIndex(entry => entry.tick === now)
    if (self) open.splice(children < 0 ? open.length : children, 0, { panel: self, tick: now })
    // A dialog opened inside this one in the same commit keeps the focus it took.
    if (children < 0) self?.querySelector<HTMLElement>('input, textarea, select, button:not(.dialog-close)')?.focus()
    // The page behind does not scroll under a dialog (a phone would otherwise drag it along).
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (event: KeyboardEvent) => {
      if (!self || open[open.length - 1]?.panel !== self) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRef.current()
      } else if (event.key === 'Tab') trapTab(event, self)
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const at = open.findIndex(entry => entry.panel === self)
      if (at >= 0) open.splice(at, 1)
      if (open.length === 0) document.body.style.overflow = overflow
      previous?.focus?.()
    }
  }, [])
  // Rendered last in <body>: above every header, and after the desktop title bar's drag regions so its
  // no-drag area wins and the buttons under the window controls' row stay clickable.
  return createPortal(
    <div className="dialog-scrim" onPointerDown={event => event.target === event.currentTarget && onClose()}>
      <div className={`dialog${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={title} ref={panel} style={{ maxWidth: width }}>
        {header ? (
          <header className="dialog-header">
            {icon && <span className="dialog-icon" aria-hidden>{icon}</span>}
            <div>
              <h2 className="dialog-title">{title}</h2>
              {description && <p className="dialog-description">{description}</p>}
            </div>
            {actions && <div className="dialog-actions">{actions}</div>}
            <button type="button" className="icon-button dialog-close" aria-label="Close" onClick={onClose}>
              <X size={16} />
            </button>
          </header>
        ) : closeButton ? (
          <button type="button" className="icon-button dialog-close dialog-close-floating" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        ) : null}
        <div className="dialog-body">{children}</div>
        {footer && <footer className="dialog-footer">{footer}</footer>}
      </div>
    </div>,
    document.body,
  )
}
