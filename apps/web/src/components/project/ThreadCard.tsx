import type { ProjectState, ReplyRef } from '../../lib/project-model'
import { plainPreview, threadActivity, threadState, threadStatusLine } from '../../lib/project-model'
import { relativeTime } from '../../lib/hooks'
import type { ThreadRecord } from '../../lib/project-types'
import type { StatusKind } from '../StatusWord'
import { WorkRow } from '../WorkRow'

/**
 * A thread's status word and its longer name (plain.md): waiting on you or blocked is "Your turn",
 * running is "Working", idle waits on someone else ("Queued"), finished is "Done", failed "Failed".
 */
export function threadMark(state: ProjectState, thread: ThreadRecord): { kind: StatusKind; label: string; progress?: number } {
  const current = threadState(state, thread)
  switch (current) {
    case 'waiting': return { kind: 'you', label: 'Waiting on you' }
    case 'blocked': return { kind: 'you', label: 'Blocked: needs you' }
    case 'failed': return { kind: 'failed', label: 'Failed' }
    case 'working': {
      const items = thread.checklist ?? []
      const done = items.filter(item => item.status === 'done').length
      return items.length ? { kind: 'working', label: 'Working', progress: done / items.length } : { kind: 'working', label: 'Working' }
    }
    case 'idle': return { kind: 'waiting', label: 'Waiting on others' }
    case 'done': return { kind: 'done', label: 'Done' }
    case 'resolved': return { kind: 'done', label: 'Resolved' }
  }
}

/**
 * The state of a thread in a few words; while working, the step it is on. Used where a thread is
 * shown on its own (the thread view's header); work rows say their own status word.
 */
export function ThreadStatus({ state, thread }: { state: ProjectState; thread: ThreadRecord }) {
  const { label, tone, step } = threadStatusLine(state, thread)
  return (
    <span className={`thread-status tone-${tone}`}>
      <span className="thread-status-text">{step ?? label}</span>
    </span>
  )
}

/**
 * A thread, shown in the main conversation where the work was handed off: a work row inside a
 * white card (work.md). Clicking opens the thread in the Workbench; the open one is tinted.
 * "Reply" is a word button that appears on hover at the right.
 */
export function ThreadCard({
  state,
  threadId,
  active,
  onOpen,
  onReply,
}: {
  state: ProjectState
  threadId: string
  active: boolean
  /** Thread id → the `updatedAt` the user last saw. Accepted for callers; the card shows state, not unread. */
  seen?: Readonly<Record<string, number>>
  onOpen: (id: string) => void
  /** Reply to the thread itself: the message goes straight to it. */
  onReply?: (ref: ReplyRef) => void
}) {
  const thread = state.threads[threadId]
  if (!thread) {
    return (
      <div className="thread-card pending" role="status">
        <span className="work-row-title">Starting a thread<span className="status-dots" aria-hidden /></span>
      </div>
    )
  }
  const mark = threadMark(state, thread)
  const current = threadState(state, thread)
  const yours = mark.kind === 'you'
  return (
    <div className={`thread-card${active ? ' active' : ''}${yours ? ' yours' : ''}`}>
      <WorkRow
        mark={mark.kind}
        markLabel={mark.label}
        progress={mark.progress}
        title={thread.label}
        line={threadActivity(state, thread)}
        failed={current === 'failed'}
        time={relativeTime(thread.updatedAt)}
        tone={yours ? 'you' : 'flat'}
        pressed={active}
        label={`Open thread ${thread.label}: ${mark.label}`}
        hint={thread.goal}
        onOpen={() => onOpen(threadId)}
        actions={onReply && (
          <button
            type="button"
            className="text-button thread-card-reply"
            aria-label={`Reply to ${thread.label}`}
            title="Reply in this thread"
            onClick={() => onReply({ id: `thread:${thread.id}`, who: 'thread', label: thread.label, agentId: thread.id, threadId: thread.id, excerpt: plainPreview(thread.goal, 110), inMain: false })}
          >Reply</button>
        )}
      />
    </div>
  )
}
