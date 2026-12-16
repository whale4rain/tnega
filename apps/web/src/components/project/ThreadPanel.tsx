import { Check, ChevronLeft, ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { errorText } from '../../lib/hooks'
import { isUnsupported, projectApi } from '../../lib/project-api'
import type { ProjectState } from '../../lib/project-model'
import { agentLabel, gitResources, threadArtifacts, threadState } from '../../lib/project-model'
import type { ChecklistItem } from '../../lib/project-types'
import type { SessionEvent } from '../../lib/types'
import { fromEvents, type Entry } from '../../lib/timeline'
import { PromptBox } from '../Composer'
import { Timeline } from '../Timeline'
import { ArtifactCards } from './Artifacts'
import { GitCard } from './GitCard'
import { ThreadStatus } from './ThreadCard'
import { ThreadMessages } from './ThreadMessages'

/**
 * One thread, opened beside the conversation. Outcomes come first: its live
 * checklist, the outputs it published and its answers. The brief and every
 * internal step stay folded until asked for.
 */
export function ThreadPanel({
  workspace,
  state,
  threadId,
  onBack,
  onExpand,
  onCollapse,
  onOpenExchange,
  onSend,
  composerContext,
  hideOutputs = false,
  layout = 'panel',
}: {
  workspace: string
  state: ProjectState
  threadId: string
  onBack?: () => void
  /** In the side panel: move the thread to the chat column. */
  onExpand?: () => void
  /** In the chat column: put the thread back in the side panel. */
  onCollapse?: () => void
  onSend?: (text: string) => Promise<boolean>
  composerContext?: ReactNode
  /** Beside an open artifact the outputs strip would only repeat what is already on screen. */
  hideOutputs?: boolean
  /**
   * `column` opens the thread in the chat column (docs/design/app.md, "Project"):
   * a "From the project chat" card on top, the composer docked below.
   */
  layout?: 'panel' | 'column'
  /** Open what this thread and the Agent that started it said to each other. */
  onOpenExchange?: (firstId: string, secondId: string) => void
}) {
  const thread = state.threads[threadId]
  const [events, setEvents] = useState<SessionEvent[] | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const projectId = state.project.id

  const loadSeq = useRef(0)

  const load = useCallback(() => {
    const seq = ++loadSeq.current
    projectApi.thread(workspace, projectId, threadId).then(detail => {
      if (seq !== loadSeq.current) return
      setEvents(detail.events)
      setError(undefined)
    }, reason => {
      if (seq === loadSeq.current) setError(errorText(reason))
    })
  }, [workspace, projectId, threadId])

  useEffect(() => {
    setEvents(undefined)
    setError(undefined)
    setNotice(undefined)
    load()
  }, [load])

  // Reload the thread's Session whenever something about it changes.
  const running = state.running[threadId]
  const updatedAt = thread?.updatedAt
  const threadMessages = state.messages.length + state.reports.length
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mounted = useRef(false)
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true
      return
    }
    clearTimeout(timer.current)
    timer.current = setTimeout(load, 250)
    return () => clearTimeout(timer.current)
  }, [running, updatedAt, threadMessages, load])

  // The parent's brief is the thread's first input; it is shown folded above, not as a message.
  const goal = thread?.goal
  const timelineAgent = useMemo(() => ({ id: threadId }), [threadId])
  const entries = useMemo<Entry[]>(() => {
    const all = events ? fromEvents(events) : []
    return goal ? all.filter(entry => !(entry.kind === 'user' && entry.text.startsWith(goal))) : all
  }, [events, goal])
  const outputs = useMemo(() => threadArtifacts(state, threadId), [state, threadId])
  const pushes = useMemo(() => gitResources(state, threadId), [state, threadId])
  // Your messages and the thread's answers, plus what the Agent that started it sent it (shown as relays).
  const parentOf = thread?.parentId
  const messages = useMemo(() => Object.values(state.envelopes)
    .filter(envelope => (envelope.placement.kind === 'thread' && envelope.placement.threadId === threadId
      && (envelope.kind === 'user-thread' || envelope.kind === 'agent-reply'))
      || (parentOf !== undefined && envelope.sender.kind === 'agent' && envelope.sender.id === parentOf
        && envelope.recipients.some(to => to.kind === 'agent' && to.id === threadId)))
    .sort((a, b) => a.createdAt - b.createdAt), [state.envelopes, threadId, parentOf])
  const authorOf = useCallback((id: string) => agentLabel(state, id), [state])

  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = scroller.current
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight
  }, [entries, messages])

  if (!thread) {
    return (
      <div className="wb-view">
        <div className="wb-toolbar"><button type="button" className="text-button thread-back" onClick={onBack} aria-label="Back to threads"><ChevronLeft size={14} aria-hidden />Threads</button><span className="muted">Thread not found</span></div>
      </div>
    )
  }

  const current = threadState(state, thread)
  const working = current === 'working'
  const parentId = thread.parentId
  const resolve = async (resolved: boolean) => {
    try {
      await projectApi.resolveThread(workspace, projectId, threadId, resolved)
    } catch (reason) {
      setNotice(isUnsupported(reason) ? 'Resolving a thread is not supported by this server yet.' : errorText(reason))
    }
  }
  const send = async (text: string, interrupt = false) => {
    if (onSend) return onSend(text)
    try {
      await projectApi.sendToThread(workspace, projectId, threadId, text, interrupt)
      return true
    } catch (reason) {
      setError(errorText(reason))
      return false
    }
  }
  const stop = async () => {
    try {
      await projectApi.stopThread(workspace, projectId, threadId)
    } catch (reason) {
      setNotice(isUnsupported(reason) ? 'Stopping a single thread is not supported by this server yet.' : errorText(reason))
    }
  }

  const actions = (
    <>
      <ThreadStatus state={state} thread={thread} />
      {parentId && onOpenExchange && (
        <button type="button" className="text-button" onClick={() => onOpenExchange(parentId, threadId)}
          aria-label={`Messages with ${agentLabel(state, parentId)}`} title={`Messages with ${agentLabel(state, parentId)}`}>Messages</button>
      )}
      {working && (
        <button type="button" className="button ghost small" onClick={() => void stop()} title="Stop this thread">
          Stop
        </button>
      )}
      {!working && (current === 'resolved'
        ? <button type="button" className="button ghost small" onClick={() => void resolve(false)} title="Reopen this thread">Reopen</button>
        : <button type="button" className="button ghost small" onClick={() => void resolve(true)} title="You took the result: move it to Resolved">Resolve</button>)}
    </>
  )
  const column = layout === 'column'
  const body = (
    <>
      {column && (
        <section className="thread-origin" aria-label="From the project chat">
          <div className="thread-origin-head">
            <span className="thread-origin-kicker">From the project chat</span>
            <span className="thread-origin-links">
              {onCollapse && <button type="button" className="text-button thread-origin-back" onClick={onCollapse}>Open in side panel</button>}
              {onBack && <button type="button" className="text-button thread-origin-back" onClick={onBack}>Back to project chat</button>}
            </span>
          </div>
          <p className="thread-origin-goal">{thread.goal}</p>
          <div className="thread-origin-actions">{actions}</div>
        </section>
      )}
      {thread.checklist && thread.checklist.length > 0 && <Checklist items={thread.checklist} working={working} />}
      {!hideOutputs && (outputs.length > 0 || pushes.length > 0) && (
        <section className="thread-outputs" aria-label="Outputs">
          {pushes.length > 0 && <div className="git-stack">{pushes.map(resource => <GitCard key={resource.id} resource={resource} />)}</div>}
          {outputs.length > 0 && <ArtifactCards workspace={workspace} projectId={projectId} artifacts={outputs} />}
        </section>
      )}
      {!column && !messages.some(message => message.sender.id === parentId && message.text.startsWith(thread.goal)) && <Brief goal={thread.goal} />}
      {notice && <div className="notice notice-info">{notice}</div>}
      {error && <div className="error-banner">{error}</div>}
      {!events && !error && <div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w60" /></div>}
      {events && events.length === 0 && <p className="muted small">Starting up…</p>}
      <ThreadMessages messages={messages} label={thread.label} running={working} threadId={threadId} goal={thread.goal} authorOf={authorOf} workspace={workspace} state={state} />
      <details className="thread-execution">
        <summary>Execution details</summary>
        <Timeline entries={entries} running={working} actions={NO_ACTIONS} agent={timelineAgent} outcomeFirst />
      </details>
    </>
  )
  const composer = (
    <>
      {composerContext}
      <PromptBox
        inline
        placeholder={`Message ${thread.label}…`}
        onSubmit={text => send(text)}
        {...(!onSend ? { onInterruptSubmit: (text: string) => send(text, true) } : {})}
        onStop={() => void stop()}
        running={working}
        allowWhileRunning
        autoFocusKey={threadId}
        resetKey={threadId}
      />
    </>
  )

  if (column) {
    return (
      <div className="thread-column" aria-label={`Thread ${thread.label}`}>
        <div className="conv-scroll" ref={scroller}>
          <div className="conv-column">{body}</div>
        </div>
        <div className="conv-dock">
          <div className="conv-column">{composer}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="wb-view thread-panel" aria-label={`Thread ${thread.label}`}>
      <div className="wb-toolbar">
        {onBack && <button type="button" className="text-button thread-back" onClick={onBack} aria-label="Back to threads"><ChevronLeft size={14} aria-hidden />Threads</button>}
        <span className="wb-toolbar-title" title={thread.goal}>{thread.label}</span>
        {actions}
        {onExpand && (
          <button type="button" className="text-button thread-expand" onClick={onExpand} title="Open this thread in the main chat area">Expand</button>
        )}
      </div>
      <div className="wb-card wb-flow thread-body">
      <div className="side-scroll" ref={scroller}>{body}</div>
      <div className="side-dock">{composer}</div>
      </div>
    </div>
  )
}

/** The thread's live checklist: what it is doing now, what is done, what is next. */
function Checklist({ items, working }: { items: readonly ChecklistItem[]; working: boolean }) {
  const done = items.filter(item => item.status === 'done').length
  return (
    <div className="plan-panel open thread-checklist">
      <div className="plan-head">
        <span className="plan-title">Checklist</span>
        <span className="plan-count">{done}/{items.length}</span>
      </div>
      <ol className="plan-items">
        {items.map((item, index) => {
          const status = item.status === 'active' && working ? 'running' : item.status
          return (
            <li key={`${index}-${item.title}`} className={`plan-item status-${status}`}>
              <span className="plan-check">
                {item.status === 'done' ? <Check size={12} strokeWidth={3} /> : status === 'running' ? <span className="spinner tiny" aria-hidden /> : null}
              </span>
              <span>{item.title}</span>
            </li>
          )
        })}
      </ol>
    </div>
  )
}

/** What the thread was asked to do, folded: it is context, not news. */
function Brief({ goal }: { goal: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`thread-brief${open ? ' open' : ''}`}>
      <button type="button" className="thread-brief-head" onClick={() => setOpen(value => !value)} aria-expanded={open} aria-label="Brief">
        <ChevronRight size={12} className="chevron" aria-hidden />
        <span>Brief</span>
      </button>
      {open && <p className="thread-brief-text">{goal}</p>}
    </div>
  )
}

/** Thread turns offer no actions; one object keeps the memoized Timeline from re-rendering. */
const NO_ACTIONS = {}
