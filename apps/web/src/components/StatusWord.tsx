import type { LightTone } from '../lib/project-model'

/**
 * Status as a word (docs/design/plain.md, "Status words"): one word for each state, the same in
 * every list. Idle has no word, so a quiet row is just its title.
 */
export type StatusKind = 'you' | 'working' | 'waiting' | 'done' | 'failed' | 'idle'

export const STATUS_WORD: Record<StatusKind, string | undefined> = {
  you: 'Your turn',
  working: 'Working',
  waiting: 'Queued',
  done: 'Done',
  failed: 'Failed',
  idle: undefined,
}

/** The project model's light tones, as status kinds. */
export const TONE_STATUS: Record<LightTone, StatusKind> = { waiting: 'you', failed: 'failed', working: 'working', ready: 'done', idle: 'idle' }

export function StatusWord({ kind, title, className }: {
  kind: StatusKind
  /** A longer description for the tooltip, such as "2 threads waiting on you". */
  title?: string | undefined
  className?: string | undefined
}) {
  const word = STATUS_WORD[kind]
  if (!word) return null
  return (
    <span className={`status-word status-${kind}${className ? ` ${className}` : ''}`} title={title && title !== word ? title : undefined}>
      {word}
      {kind === 'working' && <span className="status-dots" aria-hidden />}
    </span>
  )
}
