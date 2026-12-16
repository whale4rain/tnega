import type { ProjectRecord, ProjectThreadEntry } from './project-types'
import type { AgentType, SessionSummary } from './types'

/**
 * What a row signals at a glance (docs/design/app.md, "Layers"): one signal per row, never a word.
 * `you` is the rust dot (it waits on you: a question, or it stopped), `working` the pulsing grey
 * dot, and `idle` shows the time since it last changed.
 */
export type WorkSignal = 'you' | 'working' | 'idle'

/** Where a project thread stands; drawn as a signal (a failure needs you too). */
export type StatusKind = 'you' | 'working' | 'waiting' | 'done' | 'failed' | 'idle'

export function signalOf(kind: StatusKind): WorkSignal {
  return kind === 'you' || kind === 'failed' ? 'you' : kind === 'working' ? 'working' : 'idle'
}

/** A loose task or a project thread, as the sidebar, Home and search list them. */
export interface WorkItem {
  key: string
  /** The workspace it lives in. */
  path: string
  title: string
  signal: WorkSignal
  /** One grey line: what it asks or is doing. */
  detail?: string | undefined
  updatedAt: number
  /** A loose task. */
  sessionId?: string
  /** A project thread: its project and id. */
  project?: { id: string; name: string }
  threadId?: string
}

/** The kind of work a session does: Code, Docs or Chat. Sessions from before the switch are Code. */
export const sessionKind = (session: SessionSummary): AgentType => session.agentType ?? 'coding'

export function sessionSignal(session: SessionSummary): WorkSignal {
  if (session.waiting) return 'you'
  if (session.running) return 'working'
  return 'idle'
}

/** A thread needs you while its decision card is open, and once it stopped on a failure. */
export function threadSignal(thread: ProjectThreadEntry): WorkSignal {
  if (thread.asking) return 'you'
  if (thread.working) return 'working'
  if (thread.state === 'failed') return 'you'
  return 'idle'
}

/** The thread's one grey line: its question, why it stopped, or what it is doing. */
function threadDetail(thread: ProjectThreadEntry): string | undefined {
  if (thread.asking) return thread.asking
  if (thread.working) return thread.detail
  if (thread.state === 'failed') return `Stopped${thread.detail ? `: ${thread.detail}` : ''}`
  return undefined
}

/** Open decisions the project's chat asks itself (not one of its threads): its Chat row needs you. */
export function chatAsks(project: ProjectRecord): number {
  const byThreads = (project.threadList ?? []).filter(thread => thread.asking).length
  return Math.max(0, (project.threads?.waiting ?? 0) - byThreads)
}

export function sessionItem(path: string, session: SessionSummary): WorkItem {
  return {
    key: `s\0${path}\0${session.id}`,
    path,
    title: session.title || 'Untitled task',
    signal: sessionSignal(session),
    updatedAt: session.updatedAt,
    sessionId: session.id,
  }
}

export function threadItem(path: string, project: ProjectRecord, thread: ProjectThreadEntry): WorkItem {
  return {
    key: `t\0${path}\0${project.id}\0${thread.id}`,
    path,
    title: thread.label,
    signal: threadSignal(thread),
    detail: threadDetail(thread),
    updatedAt: thread.updatedAt,
    project: { id: project.id, name: project.name },
    threadId: thread.id,
  }
}

/** A project's chat while it asks you something itself. */
function chatItem(path: string, project: ProjectRecord): WorkItem {
  return {
    key: `c\0${path}\0${project.id}`,
    path,
    title: `${project.name} chat`,
    signal: 'you',
    detail: 'Asks you to decide',
    updatedAt: project.updatedAt,
    project: { id: project.id, name: project.name },
  }
}

/** Every project thread and every loose task of one kind, from every workspace. */
export function allWork(
  lists: ReadonlyArray<{ path: string; sessions: readonly SessionSummary[]; projects: readonly ProjectRecord[] }>,
  kind?: AgentType,
): WorkItem[] {
  return lists.flatMap(({ path, sessions, projects }) => [
    ...projects.filter(project => !project.archived).flatMap(project => [
      ...(chatAsks(project) > 0 ? [chatItem(path, project)] : []),
      ...(project.threadList ?? []).map(thread => threadItem(path, project, thread)),
    ]),
    ...sessions.filter(session => !kind || sessionKind(session) === kind).map(session => sessionItem(path, session)),
  ])
}

/** Home's three groups: what needs you (oldest first), what runs, and what finished today (newest first). */
export function homeGroups(items: readonly WorkItem[], now = Date.now()): { needsYou: WorkItem[]; running: WorkItem[]; doneToday: WorkItem[] } {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  return {
    needsYou: items.filter(item => item.signal === 'you').sort((a, b) => a.updatedAt - b.updatedAt),
    running: items.filter(item => item.signal === 'working').sort((a, b) => b.updatedAt - a.updatedAt),
    doneToday: items.filter(item => item.signal === 'idle' && item.updatedAt >= midnight.getTime())
      .sort((a, b) => b.updatedAt - a.updatedAt),
  }
}

/**
 * The time a quiet row shows instead of a signal: "now", "5m", "3h", a weekday within the week,
 * then a short date (the boards' "1h", "Tue", "Oct 3").
 */
export function shortTime(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const date = new Date(at)
  if (hours < 24 * 6) return date.toLocaleDateString('en-US', { weekday: 'short' })
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/** The words a row's signal reads as for screen readers and tooltips. */
export const SIGNAL_WORD: Record<WorkSignal, string> = {
  you: 'Needs you',
  working: 'Working',
  idle: 'Done',
}
