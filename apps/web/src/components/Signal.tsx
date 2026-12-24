import { memo, useId } from 'react'
import { shortTime, SIGNAL_WORD, type WorkSignal } from '../lib/work-items'

/** The bead's outline: a smooth, slightly uneven oval (docs/design/app.md, "Signals"). */
const BODY = 'M12.74 8.20 C12.69 8.38 12.61 8.56 12.52 8.73 C12.44 8.89 12.33 9.05 12.22 9.20 C12.12 9.35 12.01 9.49 11.90 9.63 C11.79 9.77 11.69 9.90 11.59 10.03 C11.49 10.17 11.39 10.30 11.29 10.43 C11.19 10.56 11.09 10.70 10.98 10.83 C10.86 10.96 10.75 11.09 10.61 11.21 C10.48 11.32 10.33 11.44 10.17 11.52 C10.01 11.61 9.84 11.69 9.66 11.74 C9.48 11.79 9.29 11.82 9.10 11.84 C8.92 11.86 8.73 11.85 8.54 11.84 C8.36 11.82 8.18 11.79 8.00 11.76 C7.82 11.73 7.65 11.70 7.48 11.66 C7.32 11.62 7.15 11.59 6.98 11.55 C6.82 11.52 6.65 11.48 6.48 11.44 C6.31 11.40 6.14 11.36 5.97 11.30 C5.81 11.25 5.64 11.18 5.48 11.11 C5.32 11.03 5.16 10.94 5.01 10.84 C4.87 10.74 4.74 10.62 4.62 10.50 C4.49 10.37 4.39 10.23 4.29 10.10 C4.19 9.96 4.10 9.81 4.01 9.66 C3.93 9.51 3.85 9.36 3.77 9.20 C3.70 9.04 3.62 8.88 3.55 8.72 C3.49 8.55 3.42 8.38 3.36 8.20 C3.31 8.02 3.26 7.83 3.24 7.65 C3.22 7.46 3.21 7.26 3.24 7.07 C3.27 6.89 3.33 6.69 3.41 6.52 C3.50 6.35 3.62 6.18 3.76 6.04 C3.90 5.90 4.08 5.77 4.26 5.67 C4.45 5.56 4.65 5.49 4.85 5.42 C5.05 5.36 5.27 5.32 5.46 5.28 C5.66 5.24 5.86 5.22 6.04 5.20 C6.22 5.17 6.39 5.16 6.56 5.13 C6.73 5.11 6.88 5.08 7.04 5.04 C7.20 5.01 7.36 4.97 7.51 4.94 C7.67 4.91 7.83 4.87 8.00 4.84 C8.17 4.82 8.34 4.80 8.51 4.79 C8.68 4.79 8.86 4.79 9.03 4.81 C9.20 4.83 9.38 4.86 9.55 4.90 C9.72 4.94 9.89 4.99 10.05 5.05 C10.22 5.11 10.39 5.18 10.55 5.26 C10.72 5.33 10.89 5.41 11.05 5.50 C11.22 5.59 11.39 5.68 11.55 5.79 C11.71 5.90 11.88 6.02 12.02 6.15 C12.17 6.28 12.31 6.42 12.42 6.58 C12.54 6.74 12.63 6.91 12.70 7.09 C12.76 7.26 12.80 7.46 12.80 7.64 C12.81 7.83 12.78 8.02 12.74 8.20Z'
/** The same outline, offset down and right, for its soft shadow. */
const SHADOW = 'M13.24 8.90 C13.19 9.08 13.11 9.26 13.02 9.43 C12.94 9.59 12.83 9.75 12.72 9.90 C12.62 10.05 12.51 10.19 12.40 10.33 C12.29 10.47 12.19 10.60 12.09 10.73 C11.99 10.87 11.89 11.00 11.79 11.13 C11.69 11.26 11.59 11.40 11.48 11.53 C11.36 11.66 11.25 11.79 11.11 11.91 C10.98 12.02 10.83 12.14 10.67 12.22 C10.51 12.31 10.34 12.39 10.16 12.44 C9.98 12.49 9.79 12.52 9.60 12.54 C9.42 12.56 9.23 12.55 9.04 12.54 C8.86 12.52 8.68 12.49 8.50 12.46 C8.32 12.43 8.15 12.40 7.98 12.36 C7.82 12.32 7.65 12.29 7.48 12.25 C7.32 12.22 7.15 12.18 6.98 12.14 C6.81 12.10 6.64 12.06 6.47 12.00 C6.31 11.95 6.14 11.88 5.98 11.81 C5.82 11.73 5.66 11.64 5.51 11.54 C5.37 11.44 5.24 11.32 5.12 11.20 C4.99 11.07 4.89 10.93 4.79 10.80 C4.69 10.66 4.60 10.51 4.51 10.36 C4.43 10.21 4.35 10.06 4.27 9.90 C4.20 9.74 4.12 9.58 4.05 9.42 C3.99 9.25 3.92 9.08 3.86 8.90 C3.81 8.72 3.76 8.53 3.74 8.35 C3.72 8.16 3.71 7.96 3.74 7.77 C3.77 7.59 3.83 7.39 3.91 7.22 C4.00 7.05 4.12 6.88 4.26 6.74 C4.40 6.60 4.58 6.47 4.76 6.37 C4.95 6.26 5.15 6.19 5.35 6.12 C5.55 6.06 5.77 6.02 5.96 5.98 C6.16 5.94 6.36 5.92 6.54 5.90 C6.72 5.87 6.89 5.86 7.06 5.83 C7.23 5.81 7.38 5.78 7.54 5.74 C7.70 5.71 7.86 5.67 8.01 5.64 C8.17 5.61 8.33 5.57 8.50 5.54 C8.67 5.52 8.84 5.50 9.01 5.49 C9.18 5.49 9.36 5.49 9.53 5.51 C9.70 5.53 9.88 5.56 10.05 5.60 C10.22 5.64 10.39 5.69 10.55 5.75 C10.72 5.81 10.89 5.88 11.05 5.96 C11.22 6.03 11.39 6.11 11.55 6.20 C11.72 6.29 11.89 6.38 12.05 6.49 C12.21 6.60 12.38 6.72 12.52 6.85 C12.67 6.98 12.81 7.12 12.92 7.28 C13.04 7.44 13.13 7.61 13.20 7.79 C13.26 7.96 13.30 8.16 13.30 8.34 C13.31 8.53 13.28 8.72 13.24 8.90Z'
/** The small beads beside it: x, y, radius. */
const SATELLITES = [[13.6, 4.2, 1.05], [2.6, 12.7, 0.8], [13.9, 12.4, 0.6]] as const

/** A stable phase in the 2.2 s working loop for each bead, so rows that work together do not beat in step. */
function phase(id: string): number {
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return -((hash % 22) / 10)
}

/**
 * A water bead (docs/design/app.md, "Signals"): a glossy oval with a light catch, a darker rim, a
 * soft shadow and a few tiny beads beside it. Its tone comes from the signal around it
 * (`.signal-you` rust, `.signal-working` ink that wobbles as a small bead rolls in and merges).
 */
export const Bead = memo(function Bead() {
  const id = useId()
  const fill = `bead-fill-${id.replace(/[^a-zA-Z0-9_-]/g, '')}`
  const delay = `${phase(id).toFixed(1)}s`
  return (
    <svg className="signal-dot bead" viewBox="0 0 16 16" aria-hidden focusable="false">
      <defs>
        <radialGradient id={fill} cx="42%" cy="38%" r="68%">
          <stop className="bead-hi" offset="0" />
          <stop className="bead-mid" offset="0.62" />
          <stop className="bead-rim" offset="1" />
        </radialGradient>
      </defs>
      <path className="bead-shadow" d={SHADOW} />
      <g className="bead-body" style={{ animationDelay: delay }}>
        <path d={BODY} fill={`url(#${fill})`} />
        <path className="bead-catch" d="M5.1 6.4 C5.6 5.2 6.8 4.6 8 4.6" />
        <ellipse className="bead-glint" cx="10.4" cy="10.6" rx="1.6" ry="0.7" transform="rotate(-30 10.4 10.6)" />
      </g>
      <g className="bead-merge" style={{ animationDelay: delay }}>
        <circle className="bead-drop" cx="8" cy="8" r="1.3" />
        <circle className="bead-spark" cx="7.6" cy="7.5" r="0.45" />
      </g>
      {SATELLITES.map(([x, y, r]) => (
        <g key={`${x}-${y}`}>
          <circle className="bead-drop" cx={x} cy={y} r={r} />
          <circle className="bead-spark" cx={+(x - r * 0.3).toFixed(2)} cy={+(y - r * 0.35).toFixed(2)} r={+(r * 0.32).toFixed(2)} />
        </g>
      ))}
    </svg>
  )
})

/**
 * A row's one signal (docs/design/app.md, "Layers"): a rust bead when it needs you, an ink bead that
 * wobbles while it works, and otherwise the time since it last changed in the third grey. The word
 * is for screen readers; it is never shown.
 */
export function Signal({ signal, at, count }: { signal: WorkSignal; at?: number | undefined; count?: number | undefined }) {
  if (signal === 'idle') {
    if (at === undefined || at <= 0) return null
    return <span className="signal-time" title={new Date(at).toLocaleString()}>{shortTime(at)}</span>
  }
  return (
    <span className={`signal signal-${signal}`} title={SIGNAL_WORD[signal]}>
      <Bead />
      {count !== undefined && count >= 1 && <span className="signal-count">{count}</span>}
      <span className="visually-hidden">{SIGNAL_WORD[signal]}</span>
    </span>
  )
}
