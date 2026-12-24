import { shortTime, SIGNAL_WORD, type WorkSignal } from '../lib/work-items'

/**
 * A row's one signal (docs/design/app.md, "Layers"): a rust dot when it needs you, a pulsing grey
 * dot while it works, and otherwise the time since it last changed in the third grey. The word
 * is for screen readers; it is never shown.
 */
export function Signal({ signal, at, count }: { signal: WorkSignal; at?: number | undefined; count?: number | undefined }) {
  if (signal === 'idle') {
    if (at === undefined || at <= 0) return null
    return <span className="signal-time" title={new Date(at).toLocaleString()}>{shortTime(at)}</span>
  }
  return (
    <span className={`signal signal-${signal}`} title={SIGNAL_WORD[signal]}>
      <span className="signal-dot" aria-hidden />
      {count !== undefined && count >= 1 && <span className="signal-count">{count}</span>}
      <span className="visually-hidden">{SIGNAL_WORD[signal]}</span>
    </span>
  )
}
