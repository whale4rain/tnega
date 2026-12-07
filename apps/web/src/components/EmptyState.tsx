import type { ReactNode } from 'react'

/** Kept for callers from the hand-drawn days; Plain draws no arrow (plain.md). */
export type ArrowDirection = 'left' | 'right' | 'up' | 'down'

/**
 * An empty room (plain.md): one sentence in reading size and at most one sunken button, centred in
 * its card. No icon, no drawing, no grey small print.
 */
export function EmptyState({ children, action, className }: {
  arrow?: ArrowDirection | false
  /** The one sentence. */
  children: ReactNode
  /** At most one button, rendered sunken. */
  action?: { label: string; onClick: () => void } | undefined
  className?: string | undefined
}) {
  return (
    <div className={`wb-empty${className ? ` ${className}` : ''}`}>
      <p>{children}</p>
      {action && <button type="button" className="button secondary" onClick={action.onClick}>{action.label}</button>}
    </div>
  )
}

/**
 * Loading: what is loading in words ("Reading the folder…"). No spinner, no mark.
 */
export function Loading({ children }: { children: ReactNode; size?: number }) {
  return (
    <div className="wb-loading" role="status">
      <span>{children}</span>
    </div>
  )
}
