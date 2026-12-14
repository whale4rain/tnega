/**
 * Project view model. The UI never infers state from model text: cards read
 * Thread records, the conversation reads Box envelopes, and details read each
 * Agent's Session. `reduceProject` folds the live stream into a snapshot.
 */
import type {
  ProjectPullRequest,
  PullRequestState,
  ArtifactFact,
  ArtifactRef,
  BoxEnvelope,
  BoxMessageKind,
  BoxReaction,
  ReactionEmoji,
  MemoryFact,
  ProjectRecord,
  ProjectSnapshot,
  ProjectStreamEvent,
  ProjectThreadSummary,
  ProjectUsage,
  ResourceFact,
  RoutineFact,
  ThreadRecord,
  ThreadState,
  UserDecision,
} from './project-types'
import { REACTIONS, isReactionEmoji } from './project-types'
import type { Weather } from './weather'

export interface Approval {
  id: string
  tool: string
  input: string
}

export interface ProjectState {
  project: ProjectRecord
  coordinatorId: string
  cursor: number
  threads: Record<string, ThreadRecord>
  /** Main conversation envelopes, ordered by arrival. */
  messages: BoxEnvelope[]
  /** Child → coordinator reports, used to show a thread's latest result on its card. */
  reports: BoxEnvelope[]
  memory: MemoryFact[]
  artifacts: ArtifactFact[]
  resources: ResourceFact[]
  routines: RoutineFact[]
  /** Text an agent is producing right now, keyed by agent id. */
  live: Record<string, string>
  /** The latest tool step of each running agent, in a few words. */
  activity: Record<string, string>
  running: Record<string, boolean>
  approvals: Approval[]
  /** Open decision cards, oldest first: the only things that ask for the user on their own. */
  decisions: UserDecision[]
  /** Every envelope seen, by id, so replies can point at their source. */
  envelopes: Record<string, BoxEnvelope>
  /** Emoji reactions by record id (see `reactionKey`). */
  reactions: Record<string, BoxReaction>
}

/** The record id the server gives a reaction: message · who · emoji name. */
export function reactionKey(messageId: string, by: BoxReaction['by'], emoji: ReactionEmoji): string {
  return `${messageId}:${by.kind === 'user' ? 'user' : `agent:${by.id}`}:${REACTIONS[emoji]}`
}

function reactionFrom(data: unknown): BoxReaction | undefined {
  if (!data || typeof data !== 'object') return undefined
  const { messageId, emoji, by, createdAt } = data as Record<string, unknown>
  if (typeof messageId !== 'string' || !isReactionEmoji(emoji) || !by || typeof by !== 'object') return undefined
  const address = by as Record<string, unknown>
  const who: BoxReaction['by'] | undefined = address.kind === 'user' ? { kind: 'user', id: 'user' }
    : address.kind === 'agent' && typeof address.id === 'string' ? { kind: 'agent', id: address.id } : undefined
  return who ? { messageId, emoji, by: who, createdAt: typeof createdAt === 'number' ? createdAt : 0 } : undefined
}

/** A `decision` commit as a card, or nothing when its data is not one. */
function decisionFrom(id: string, data: unknown): UserDecision | undefined {
  if (!data || typeof data !== 'object') return undefined
  const value = data as Record<string, unknown>
  if (typeof value.question !== 'string' || typeof value.askedBy !== 'string' || !Array.isArray(value.options)
    || typeof value.recommended !== 'number' || (value.state !== 'open' && value.state !== 'answered' && value.state !== 'withdrawn')) return undefined
  const options = value.options.flatMap(option => {
    if (!option || typeof option !== 'object') return []
    const { label, consequence } = option as Record<string, unknown>
    return typeof label === 'string' && typeof consequence === 'string' ? [{ label, consequence }] : []
  })
  return {
    id,
    askedBy: value.askedBy,
    question: value.question,
    options,
    recommended: value.recommended,
    state: value.state,
    createdAt: typeof value.createdAt === 'number' ? value.createdAt : Date.now(),
    ...(typeof value.threadId === 'string' ? { threadId: value.threadId } : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  }
}

/** One emoji on one message: how many, whether you are among them, and who. */
export interface ReactionGroup {
  emoji: ReactionEmoji
  count: number
  mine: boolean
  names: string[]
}

/** A message's reactions grouped by emoji, in the order they were first given. */
export function reactionsOf(state: ProjectState, messageId: string): ReactionGroup[] {
  const groups: ReactionGroup[] = []
  const list = Object.values(state.reactions).filter(reaction => reaction.messageId === messageId)
    .sort((a, b) => a.createdAt - b.createdAt)
  for (const reaction of list) {
    let group = groups.find(item => item.emoji === reaction.emoji)
    if (!group) {
      group = { emoji: reaction.emoji, count: 0, mine: false, names: [] }
      groups.push(group)
    }
    group.count += 1
    if (reaction.by.kind === 'user') group.mine = true
    group.names.push(reaction.by.kind === 'user' ? 'You' : agentLabel(state, reaction.by.id))
  }
  return groups
}

/**
 * The messages an envelope answers. `causationId` is what the backend records
 * today; `replyTo` is the proposed explicit list (see web-contract.md).
 */
export function repliesOf(envelope: BoxEnvelope): string[] {
  const ids = [...(envelope.replyTo ?? []), ...(envelope.causationId ? [envelope.causationId] : [])]
  return [...new Set(ids)]
}

export function fromSnapshot(snapshot: ProjectSnapshot, localReplies: Record<string, string> = {}): ProjectState {
  const threads: Record<string, ThreadRecord> = {}
  for (const thread of snapshot.threads) threads[thread.id] = thread
  const running: Record<string, boolean> = {}
  for (const thread of snapshot.threads) running[thread.id] = snapshot.running?.[thread.id] ?? (thread.state === 'working')
  // Replies the user picked are remembered locally until the server stores them.
  const withLocal = (envelope: BoxEnvelope): BoxEnvelope => {
    const local = localReplies[envelope.messageId]
    return local && !envelope.causationId ? { ...envelope, causationId: local } : envelope
  }
  const messages = snapshot.messages.map(withLocal)
  const envelopes: Record<string, BoxEnvelope> = {}
  for (const envelope of [...messages, ...snapshot.inboxMessages, ...(snapshot.threadMessages ?? []), ...(snapshot.agentMessages ?? [])]) envelopes[envelope.messageId] = envelope
  const reactions: Record<string, BoxReaction> = {}
  for (const reaction of snapshot.reactions ?? []) {
    if (isReactionEmoji(reaction.emoji)) reactions[reactionKey(reaction.messageId, reaction.by, reaction.emoji)] = reaction
  }
  return {
    envelopes,
    reactions,
    project: snapshot.project,
    coordinatorId: snapshot.coordinatorId,
    cursor: snapshot.cursor,
    threads,
    messages: sortByTime(messages),
    reports: sortByTime(snapshot.inboxMessages),
    memory: snapshot.memory.filter(m => !m.deleted),
    artifacts: snapshot.library.artifacts.filter(a => !a.deleted),
    resources: snapshot.library.resources.filter(r => !r.deleted),
    routines: (snapshot.routines ?? []).filter(r => !r.deleted),
    live: {},
    activity: {},
    running,
    approvals: [],
    decisions: (snapshot.decisions ?? []).filter(decision => decision.state === 'open'),
  }
}

function sortByTime(list: readonly BoxEnvelope[]): BoxEnvelope[] {
  return [...list].sort((a, b) => a.createdAt - b.createdAt)
}

function upsert<T extends { id: string }>(list: readonly T[], record: T, deleted: boolean): T[] {
  const rest = list.filter(item => item.id !== record.id)
  if (deleted) return rest
  const index = list.findIndex(item => item.id === record.id)
  if (index < 0) return [...rest, record]
  const copy = list.slice()
  copy[index] = record
  return copy
}

export function reduceProject(state: ProjectState, event: ProjectStreamEvent): ProjectState {
  switch (event.type) {
    case 'snapshot': return fromSnapshot(event.snapshot, Object.fromEntries(
      Object.values(state.envelopes).flatMap(envelope => envelope.causationId ? [[envelope.messageId, envelope.causationId]] : []),
    ))
    case 'project': return { ...state, project: event.project }
    case 'message': {
      const envelope = event.envelope
      const cursor = Math.max(state.cursor, event.seq)
      const seen = (list: readonly BoxEnvelope[]) => list.some(m => m.messageId === envelope.messageId)
      // Keep reply links from the optimistic copy if the echo lacks them.
      const known = state.envelopes[envelope.messageId]
      const merged = known?.causationId && !envelope.causationId ? { ...envelope, causationId: known.causationId } : envelope
      let next: ProjectState = { ...state, cursor, envelopes: { ...state.envelopes, [envelope.messageId]: merged } }
      if (envelope.placement.kind === 'main' && !seen(state.messages)) {
        next = { ...next, messages: [...state.messages, envelope] }
      }
      const toCoordinator = envelope.sender.kind === 'agent' && envelope.sender.id !== state.coordinatorId
        && envelope.recipients.some(r => r.kind === 'agent' && r.id === state.coordinatorId)
      if (toCoordinator && !seen(state.reports)) next = { ...next, reports: [...state.reports, envelope] }
      // A published reply supersedes the text that was streaming for it.
      if (envelope.kind === 'agent-reply' && envelope.sender.kind === 'agent' && state.live[envelope.sender.id]) {
        const live = { ...next.live }
        delete live[envelope.sender.id]
        next = { ...next, live }
      }
      return next
    }
    case 'commit': {
      if (event.kind === 'agent' && event.data && typeof event.data === 'object') {
        // Commit frames carry the record's data but not always its timestamps.
        const data = event.data as Partial<ThreadRecord>
        const previous = state.threads[event.id]
        const now = Date.now()
        const thread = {
          ...previous,
          ...data,
          id: event.id,
          createdAt: data.createdAt ?? previous?.createdAt ?? now,
          updatedAt: data.updatedAt ?? now,
        } as ThreadRecord
        return { ...state, threads: { ...state.threads, [event.id]: thread } }
      }
      if (event.kind === 'memory') {
        const previous = state.memory.find(item => item.id === event.id)
        return { ...state, memory: upsert(state.memory, commitToFact(event, previous) as MemoryFact, event.deleted) }
      }
      if (event.kind === 'artifact') {
        const previous = state.artifacts.find(item => item.id === event.id)
        return { ...state, artifacts: upsert(state.artifacts, commitToFact(event, previous) as ArtifactFact, event.deleted) }
      }
      if (event.kind === 'resource') {
        const previous = state.resources.find(item => item.id === event.id)
        return { ...state, resources: upsert(state.resources, commitToFact(event, previous) as ResourceFact, event.deleted) }
      }
      if (event.kind === 'routine') {
        const previous = state.routines.find(item => item.id === event.id)
        const fact = commitToFact(event, previous)
        if (!event.deleted && !isRoutineData(fact.data)) return state
        const routine: RoutineFact = { ...fact, data: fact.data as unknown as RoutineFact['data'] }
        return { ...state, routines: upsert(state.routines, routine, event.deleted) }
      }
      if (event.kind === 'decision') {
        const decision = decisionFrom(event.id, event.data)
        const rest = state.decisions.filter(item => item.id !== event.id)
        if (event.deleted || !decision || decision.state !== 'open') {
          return rest.length === state.decisions.length ? state : { ...state, decisions: rest }
        }
        return { ...state, decisions: [...rest, decision].sort((a, b) => a.createdAt - b.createdAt) }
      }
      if (event.kind === 'reaction') {
        const reactions = { ...state.reactions }
        const reaction = reactionFrom(event.data)
        if (event.deleted || !reaction) delete reactions[event.id]
        else reactions[event.id] = reaction
        return { ...state, reactions }
      }
      if (event.kind === 'project' && event.id === state.project.id && event.data && typeof event.data === 'object') {
        return { ...state, project: { ...state.project, ...(event.data as Partial<ProjectRecord>) } }
      }
      return state
    }
    case 'chunk':
      return { ...state, live: { ...state.live, [event.agentId]: (state.live[event.agentId] ?? '') + event.text } }
    case 'agent-status': {
      const running = { ...state.running, [event.agentId]: event.status === 'running' }
      const activity = { ...state.activity }
      delete activity[event.agentId]
      if (event.status === 'running') {
        // A new run starts a fresh draft.
        const live = { ...state.live }
        delete live[event.agentId]
        return { ...state, running, live, activity }
      }
      return { ...state, running, activity }
    }
    case 'activity':
      return { ...state, activity: { ...state.activity, [event.agentId]: event.text } }
    case 'approval/request':
      if (state.approvals.some(a => a.id === event.id)) return state
      return { ...state, approvals: [...state.approvals, { id: event.id, tool: event.tool, input: event.input }] }
    default:
      return state
  }
}

function commitToFact(
  event: Extract<ProjectStreamEvent, { type: 'commit' }>,
  previous?: { author: string; version: number; createdAt: number; source: FactSource },
) {
  const now = Date.now()
  return {
    kind: event.kind,
    id: event.id,
    seq: event.seq,
    // Older servers omit metadata on commit frames; editors re-read history
    // before writing, so an unknown version is safe.
    version: event.version ?? (previous ? previous.version + 1 : 0),
    data: event.data as Record<string, unknown>,
    author: event.author ?? previous?.author ?? '',
    source: event.source ?? previous?.source ?? {},
    createdAt: previous?.createdAt ?? event.updatedAt ?? now,
    updatedAt: event.updatedAt ?? now,
    deleted: event.deleted,
  }
}

type FactSource = { messageId?: string; sessionEventId?: string; agentId?: string }

function isRoutineData(data: Record<string, unknown>): boolean {
  return typeof data.title === 'string' && typeof data.prompt === 'string'
    && typeof data.enabled === 'boolean' && typeof data.nextRunAt === 'number'
    && typeof data.schedule === 'object' && data.schedule !== null
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/** What a message is answering, resolved for display. */
export interface ReplyRef {
  id: string
  who: 'you' | 'coordinator' | 'thread'
  /** Display name of the author, e.g. "You", "Coordinator" or a thread label. */
  label: string
  /** The agent id to draw an avatar for, when the author is an agent. */
  agentId?: string
  /** Thread the message belongs to, when it lives outside the main conversation. */
  threadId?: string
  excerpt: string
  /** Whether the source is rendered in the main conversation (so it can be scrolled to). */
  inMain: boolean
}

export function replyRef(state: ProjectState, id: string): ReplyRef | undefined {
  const source = state.envelopes[id]
  if (!source) return undefined
  const inMain = source.placement.kind === 'main' && (source.kind === 'user-message' || source.kind === 'agent-reply')
  if (source.sender.kind === 'user') {
    // "The user wrote in thread …" notices point at a message sent to a thread.
    const threadId = source.threadId ?? (source.placement.kind === 'thread' ? source.placement.threadId : undefined)
    const quoted = source.kind === 'notice' ? source.text.replace(/^The user wrote in thread "[^"]*" \([^)]*\): /, '') : source.text
    return {
      id,
      who: 'you',
      label: threadId ? `You → ${state.threads[threadId]?.label ?? 'thread'}` : 'You',
      ...(threadId ? { threadId } : {}),
      excerpt: plainPreview(quoted, 110),
      inMain,
    }
  }
  const agentId = source.sender.id
  if (agentId === state.coordinatorId) {
    return { id, who: 'coordinator', label: 'Coordinator', agentId, excerpt: plainPreview(source.text, 110), inMain }
  }
  return {
    id,
    who: 'thread',
    label: state.threads[agentId]?.label ?? 'Thread',
    agentId,
    threadId: agentId,
    excerpt: plainPreview(source.text, 110),
    inMain,
  }
}

export type MainItem =
  | { kind: 'user'; id: string; text: string; at: number; replyTo: ReplyRef[] }
  | { kind: 'coordinator'; id: string; text: string; at: number; replyTo: ReplyRef[]; refs: ArtifactRef[] }
  /** Threads the coordinator handed work to, or that wrote back: links that open each thread. */
  | { kind: 'threads'; id: string; threadIds: string[]; at: number }
  /** A push or pull request a thread made: a card with its status, at the time of its latest change. */
  | { kind: 'git'; id: string; resource: ResourceFact; at: number }

/** Exact pair, both directions, deduplicated by the durable message identity. */
export function exchangeMessages(state: ProjectState, firstId: string, secondId: string): BoxEnvelope[] {
  return sortByTime(Object.values(state.envelopes).filter(message => message.sender.kind === 'agent'
    && ((message.sender.id === firstId && message.recipients.some(to => to.kind === 'agent' && to.id === secondId))
      || (message.sender.id === secondId && message.recipients.some(to => to.kind === 'agent' && to.id === firstId)))))
}

export function agentLabel(state: ProjectState, id: string): string {
  return id === state.coordinatorId ? 'Coordinator' : state.threads[id]?.label ?? 'Agent'
}

/**
 * The main conversation: what the user said, what the coordinator said, and
 * one link per thread where work was first handed off. Thread results, notices and
 * internal steps stay out of it; they live in their own thread.
 */
export function mainTimeline(state: ProjectState): MainItem[] {
  const items: MainItem[] = []
  // A reply to the message right above it needs no link; anything further away does.
  const refs = (message: BoxEnvelope): ReplyRef[] => {
    let previous: MainItem | undefined
    for (let i = items.length - 1; i >= 0 && !previous; i -= 1) {
      const item = items[i]!
      if (item.kind === 'user' || item.kind === 'coordinator') previous = item
    }
    return repliesOf(message)
      .filter(id => id !== previous?.id)
      .map(id => replyRef(state, id))
      .filter((ref): ref is ReplyRef => ref !== undefined)
  }
  const communications = Object.values(state.envelopes).filter(message => message.sender.kind === 'agent'
    && message.recipients.some(to => to.kind === 'agent')
    && message.kind !== 'complete' && message.kind !== 'notice' && message.kind !== 'agent-reply')
  const timeline = sortByTime([...new Map([...state.messages, ...communications].map(message => [message.messageId, message])).values()])
  const linked = new Set<string>()
  for (const message of timeline) {
    switch (message.kind) {
      case 'user-message':
        items.push({ kind: 'user', id: message.messageId, text: message.text, at: message.createdAt, replyTo: refs(message) })
        break
      case 'agent-reply':
        if (message.text.trim() || message.refs?.length) {
          items.push({ kind: 'coordinator', id: message.messageId, text: message.text, at: message.createdAt, replyTo: refs(message), refs: message.refs ?? [] })
        }
        break
      case 'dispatch':
      case 'progress':
      case 'request':
      case 'blocked':
      case 'failed': {
        if (message.sender.kind !== 'agent') break
        // The thread is whichever party is not the coordinator: the recipient of
        // a dispatch, the sender of a request or report.
        const parties = [message.sender.id, ...message.recipients.filter(to => to.kind === 'agent').map(to => to.id)]
        // Legacy dispatch snapshots can name the Thread only in threadId.
        if (message.threadId) parties.push(message.threadId)
        // A thread's link appears once, where it first came up; it shows live status, so later
        // traffic with the same thread adds nothing (the coordinator links it in text when it matters).
        const threadIds = [...new Set(parties)].filter(id => id !== state.coordinatorId && !linked.has(id))
        if (!threadIds.length) break
        for (const id of threadIds) linked.add(id)
        const last = items.at(-1)
        if (last?.kind === 'threads' && message.createdAt - last.at < 5 * 60_000) {
          for (const id of threadIds) if (!last.threadIds.includes(id)) last.threadIds.push(id)
        } else {
          items.push({ kind: 'threads', id: message.messageId, threadIds, at: message.createdAt })
        }
        break
      }
      default:
        break
    }
  }
  // Pushes and pull requests interleave by the time they last changed.
  const git = gitResources(state)
  if (git.length) {
    const cards: MainItem[] = git.map(resource => ({ kind: 'git', id: resource.id, resource, at: resource.updatedAt }))
    return [...items, ...cards].sort((a, b) => a.at - b.at)
  }
  // Raw assistant chunks may belong to internal tool steps. Only published
  // Box messages become chat bubbles; status events show that work continues.
  return items
}

/** Worker threads, excluding the coordinator itself. */
export function workerThreads(state: ProjectState): ThreadRecord[] {
  return Object.values(state.threads)
    .filter(thread => thread.id !== state.coordinatorId)
    .sort((a, b) => a.createdAt - b.createdAt)
}

export function latestReport(state: ProjectState, threadId: string): BoxEnvelope | undefined {
  for (let i = state.reports.length - 1; i >= 0; i -= 1) {
    const report = state.reports[i]
    if (report?.sender.kind === 'agent' && report.sender.id === threadId) return report
  }
  return undefined
}

export type ThreadTone = 'working' | 'attention' | 'idle' | 'done' | 'failed'

export const THREAD_STATE: Record<ThreadState, { label: string; tone: ThreadTone }> = {
  working: { label: 'Working', tone: 'working' },
  waiting: { label: 'Waiting on a decision', tone: 'attention' },
  blocked: { label: 'Blocked', tone: 'attention' },
  idle: { label: 'Idle', tone: 'idle' },
  done: { label: 'Done', tone: 'done' },
  failed: { label: 'Failed', tone: 'failed' },
  resolved: { label: 'Resolved', tone: 'idle' },
}

/**
 * The one line a card shows: the state, and while working the step the
 * thread's live checklist marks active (or how far through it is).
 */
export function threadStatusLine(state: ProjectState, thread: ThreadRecord): { label: string; tone: ThreadTone; step?: string } {
  const current = threadState(state, thread)
  const { label, tone } = THREAD_STATE[current]
  const items = thread.checklist ?? []
  if (current !== 'working') return { label, tone }
  if (items.length === 0) {
    // No checklist: the latest tool step says what the thread is doing.
    const step = state.activity[thread.id]
    return step ? { label, tone, step } : { label, tone }
  }
  const active = items.find(item => item.status === 'active')
  const done = items.filter(item => item.status === 'done').length
  return { label, tone, step: active ? active.title : `${done} of ${items.length} steps` }
}

/** States a thread reaches that the user should hear about. */
const SETTLED: ReadonlySet<ThreadState> = new Set(['done', 'idle', 'failed', 'waiting', 'blocked'])

/**
 * A thread reported, failed or needs a decision since the user last opened
 * it. `seen` maps thread id → the `updatedAt` the user last saw.
 */
export function isUnread(state: ProjectState, thread: ThreadRecord, seen: Readonly<Record<string, number>>): boolean {
  if (!SETTLED.has(threadState(state, thread))) return false
  return (seen[thread.id] ?? 0) < thread.updatedAt
}

/** What finished while the user was away, for the one digest shown when they come back. */
export interface AwayDigest {
  done: ThreadRecord[]
  failed: ThreadRecord[]
}

/**
 * Results that arrived while the user was away (`since` is when they left),
 * which they have not opened since. Results stay in their threads; this is the
 * one place the room lists them, and only after an absence.
 */
export function awayDigest(state: ProjectState, seen: Readonly<Record<string, number>>, since: number): AwayDigest {
  const digest: AwayDigest = { done: [], failed: [] }
  for (const thread of workerThreads(state)) {
    if (thread.updatedAt <= since || (seen[thread.id] ?? 0) >= thread.updatedAt) continue
    const current = threadState(state, thread)
    if (current === 'done') digest.done.push(thread)
    else if (current === 'failed') digest.failed.push(thread)
  }
  return digest
}

// ---------------------------------------------------------------------------
// The Board
// ---------------------------------------------------------------------------

export type BoardColumnKey = 'needs' | 'working' | 'ready' | 'idle' | 'resolved'

export interface BoardColumn {
  key: BoardColumnKey
  label: string
  /** What the column means, for its tooltip. */
  hint: string
  threads: ThreadRecord[]
}

const COLUMNS: ReadonlyArray<Omit<BoardColumn, 'threads'>> = [
  { key: 'needs', label: 'Needs you', hint: 'Waiting on a decision, blocked, or failed' },
  { key: 'working', label: 'Working', hint: 'Running right now' },
  { key: 'ready', label: 'Ready', hint: 'Reported back; the result is waiting for you' },
  { key: 'idle', label: 'Idle', hint: 'Nothing pending; can take more work' },
  { key: 'resolved', label: 'Resolved', hint: 'You took the result' },
]

export function boardColumn(state: ProjectState, thread: ThreadRecord, seen: Readonly<Record<string, number>>): BoardColumnKey {
  const current = threadState(state, thread)
  if (current === 'waiting' || current === 'blocked' || current === 'failed') return 'needs'
  if (current === 'working') return 'working'
  if (current === 'resolved') return 'resolved'
  return (seen[thread.id] ?? 0) < thread.updatedAt ? 'ready' : 'idle'
}

/** Threads by where they stand, most recently changed first. Every column is returned, even empty. */
export function board(state: ProjectState, seen: Readonly<Record<string, number>>): BoardColumn[] {
  const columns = COLUMNS.map(column => ({ ...column, threads: [] as ThreadRecord[] }))
  for (const thread of workerThreads(state)) {
    const key = boardColumn(state, thread, seen)
    columns.find(column => column.key === key)!.threads.push(thread)
  }
  for (const column of columns) column.threads.sort((a, b) => b.updatedAt - a.updatedAt)
  return columns
}

export function startOfDay(now: number): number {
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  return day.getTime()
}

export interface Today {
  started: number
  finished: number
  artifacts: number
  /** Prompt plus completion tokens since midnight, when the server reports usage. */
  tokens?: number
}

/** What threads did between `from` and `to`. */
export function activity(state: ProjectState, from: number, to = Infinity): Today {
  const within = (at: number) => at >= from && at < to
  const threads = workerThreads(state)
  return {
    started: threads.filter(thread => within(thread.createdAt)).length,
    finished: threads.filter(thread => within(thread.updatedAt)
      && (thread.state === 'done' || thread.state === 'resolved')).length,
    artifacts: state.artifacts.filter(artifact => within(artifact.createdAt)).length,
  }
}

/** What threads did since midnight, with tokens when the server reports usage. */
export function today(state: ProjectState, now: number, usage?: ProjectUsage): Today {
  const result = activity(state, startOfDay(now))
  if (usage?.since) result.tokens = usage.since.promptTokens + usage.since.completionTokens
  return result
}

export interface Greeting {
  /** A few words for the time of day, set in the display serif. */
  title: string
  /** How things stand now, in a sentence or two. */
  now: string
  /** A short recap of yesterday (mornings) or today so far, when anything happened. */
  recap?: string
}

/** "Research", "Research and Writer", "3 threads". */
function threadNames(threads: readonly ThreadRecord[]): string {
  if (threads.length > 2) return `${threads.length} threads`
  return threads.map(thread => thread.label).join(' and ')
}

function recapLine(day: Today): string | undefined {
  const parts = [
    day.finished ? `${day.finished} ${day.finished === 1 ? 'thread' : 'threads'} finished` : '',
    day.artifacts ? `${day.artifacts} ${day.artifacts === 1 ? 'output was' : 'outputs were'} added` : '',
    !day.finished && day.started ? `${day.started} ${day.started === 1 ? 'thread' : 'threads'} started` : '',
  ].filter(Boolean)
  if (parts.length === 0) return undefined
  const sentence = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]
  return day.tokens ? `${sentence}, using ${formatCount(day.tokens)} tokens` : sentence
}

/**
 * The Board's opening words: a greeting for the time of day, how the work
 * stands in plain words, and a one-line recap — yesterday's in the morning,
 * today's so far later on. Words instead of a chart (tnega-design §5.7).
 */
export function greeting(columns: readonly BoardColumn[], state: ProjectState, now: number, usage?: ProjectUsage): Greeting {
  const lane = (key: BoardColumnKey) => columns.find(column => column.key === key)?.threads ?? []
  const needs = lane('needs')
  const working = lane('working')
  const ready = lane('ready')
  const hour = new Date(now).getHours()
  const quiet = needs.length === 0
  const title = hour < 5 ? 'Working late.'
    : hour < 12 ? 'Good morning.'
      : hour < 14 ? (quiet ? 'Lunchtime.' : 'Good afternoon.')
        : hour < 18 ? 'Good afternoon.'
          : hour < 22 ? 'Good evening.' : 'Working late.'

  const sentences: string[] = []
  if (needs.length) {
    const failed = needs.filter(thread => threadState(state, thread) === 'failed')
    const waiting = needs.filter(thread => threadState(state, thread) !== 'failed')
    if (waiting.length) sentences.push(`${threadNames(waiting)} ${waiting.length === 1 ? 'is' : 'are'} waiting on you.`)
    if (failed.length) sentences.push(`${threadNames(failed)} failed and could use a look.`)
  }
  if (ready.length) sentences.push(ready.length === 1 ? `${ready[0]?.label} has a result ready.` : `${ready.length} results are ready.`)
  if (working.length) sentences.push(`${threadNames(working)} ${working.length === 1 ? 'is' : 'are'} still working${quiet ? ', so there is nothing to do but wait' : ''}.`)
  if (sentences.length === 0) sentences.push(hour >= 12 && hour < 14 ? 'Nothing needs you, so go and eat.' : 'Nothing needs you right now.')
  else if (quiet && hour >= 12 && hour < 14 && !ready.length) sentences.push('A good moment for lunch.')

  const midnight = startOfDay(now)
  const yesterday = recapLine(activity(state, startOfDay(midnight - 1), midnight))
  const sofar = recapLine(today(state, now, usage))
  const recap = hour < 12
    ? (yesterday ? `Yesterday, ${yesterday}.` : sofar && `So far today, ${sofar}.`)
    : (sofar ? `So far today, ${sofar}.` : yesterday && `Yesterday, ${yesterday}.`)
  return { title, now: sentences.join(' '), ...(recap ? { recap } : {}) }
}

/** What a line of the Board's "Recently" says a thread did. */
export type BoardEventKind = 'started' | 'reported' | 'finished' | 'asked' | 'blocked' | 'failed' | 'output' | 'pushed' | 'pull-request'

export interface BoardEvent {
  id: string
  kind: BoardEventKind
  threadId: string
  /** The thread's title. */
  label: string
  /** A few words on what happened: the report's first line, the output's title, the branch. */
  text: string
  at: number
}

const REPORT_EVENT: Partial<Record<BoxMessageKind, BoardEventKind>> = {
  progress: 'reported',
  complete: 'finished',
  request: 'asked',
  blocked: 'blocked',
  failed: 'failed',
}

/**
 * The Board's "Recently": the latest things threads did — started, reported,
 * asked, published an output, pushed — newest first.
 */
export function boardFeed(state: ProjectState, limit = 4): BoardEvent[] {
  const threads = new Map(workerThreads(state).map(thread => [thread.id, thread]))
  const events: BoardEvent[] = []
  const add = (event: Omit<BoardEvent, 'label'>) => {
    const thread = threads.get(event.threadId)
    if (thread) events.push({ ...event, label: thread.label })
  }
  for (const thread of threads.values()) {
    add({ id: `start:${thread.id}`, kind: 'started', threadId: thread.id, text: plainPreview(thread.goal, 90), at: thread.createdAt })
  }
  for (const report of state.reports) {
    const kind = REPORT_EVENT[report.kind]
    if (!kind || report.sender.kind !== 'agent') continue
    add({ id: report.messageId, kind, threadId: report.sender.id, text: plainPreview(report.text, 90), at: report.createdAt })
  }
  for (const artifact of state.artifacts) {
    add({ id: artifact.id, kind: 'output', threadId: artifact.author, text: artifact.data.title, at: artifact.createdAt })
  }
  for (const resource of state.resources) {
    const git = resource.data.git
    if (!git) continue
    const pr = git.kind === 'pull-request'
    const text = pr && git.number !== undefined ? `#${git.number}` : git.branch ?? resource.data.title
    add({ id: resource.id, kind: pr ? 'pull-request' : 'pushed', threadId: resource.author, text, at: resource.updatedAt })
  }
  return events.sort((a, b) => b.at - a.at).slice(0, limit)
}

/**
 * One thread's weather (docs/design/weather-language.md): snow when it waits
 * on you, storm when it failed, drizzle while it works, clear otherwise.
 */
export function threadWeather(state: ProjectState, thread: ThreadRecord): Weather {
  const current = threadState(state, thread)
  if (current === 'waiting' || current === 'blocked') return 'snow'
  if (current === 'failed') return 'storm'
  if (current === 'working') return 'drizzle'
  return 'clear'
}

/** The project's forecast: the most urgent weather among its threads. */
export function projectWeather(state: ProjectState): Weather {
  const weathers = workerThreads(state).map(thread => threadWeather(state, thread))
  if (weathers.includes('storm')) return 'storm'
  if (weathers.includes('snow')) return 'snow'
  const working = weathers.filter(weather => weather === 'drizzle').length
  if (working >= 2) return 'rain'
  if (working === 1) return 'drizzle'
  return 'clear'
}

/**
 * The line under a Board card's title: the step it is on, what it is waiting
 * for, or the first line of what it reported.
 */
export function threadActivity(state: ProjectState, thread: ThreadRecord): string | undefined {
  const current = threadState(state, thread)
  if (current === 'working') return threadStatusLine(state, thread).step ?? 'Working'
  if ((current === 'waiting' || current === 'blocked' || current === 'failed') && thread.detail) return plainPreview(thread.detail, 140)
  const report = latestReport(state, thread.id)
  if (report?.text.trim()) return plainPreview(report.text, 140)
  return thread.detail ? plainPreview(thread.detail, 140) : undefined
}

export function checklistProgress(thread: ThreadRecord): { done: number; total: number } | undefined {
  const items = thread.checklist ?? []
  if (!items.length) return undefined
  return { done: items.filter(item => item.status === 'done').length, total: items.length }
}

export function formatCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

export function formatActive(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** Library entries for a message's artifact references, in reference order. */
export function artifactsFor(state: ProjectState, refs: readonly ArtifactRef[]): ArtifactFact[] {
  return refs
    .map(ref => state.artifacts.find(artifact => ref.artifactId ? artifact.id === ref.artifactId : artifact.id === ref.hash || artifact.data.hash === ref.hash))
    .filter((artifact): artifact is ArtifactFact => artifact !== undefined)
}

/** Pushes and pull requests recorded in the Library, oldest change first. */
export function gitResources(state: ProjectState, author?: string): ResourceFact[] {
  return state.resources
    .filter(resource => resource.data.git && (author === undefined || resource.author === author))
    .sort((a, b) => a.updatedAt - b.updatedAt)
}

/** Artifacts a thread published, oldest first. */
export function threadArtifacts(state: ProjectState, threadId: string): ArtifactFact[] {
  return state.artifacts.filter(artifact => artifact.author === threadId).sort((a, b) => a.createdAt - b.createdAt)
}

/**
 * A thread's status light: the compact form of its weather (see
 * docs/design/weather-language.md), so each colour keeps one meaning. Snow
 * (waiting on you or blocked) is the warning light, storm the danger light,
 * drizzle the working light; a result you have not opened yet is green.
 */
export type LightTone = 'waiting' | 'failed' | 'working' | 'ready' | 'idle'

export function threadLight(state: ProjectState, thread: ThreadRecord, seen?: Readonly<Record<string, number>>): LightTone {
  const weather = threadWeather(state, thread)
  if (weather === 'snow') return 'waiting'
  if (weather === 'storm') return 'failed'
  if (weather === 'drizzle') return 'working'
  return seen && isUnread(state, thread, seen) ? 'ready' : 'idle'
}

export const LIGHT_LABEL: Record<LightTone, string> = {
  waiting: 'Waiting on you',
  failed: 'Failed',
  working: 'Working',
  ready: 'New result',
  idle: 'No news',
}

/**
 * A project's light in the sidebar, from the server's thread summary: amber
 * when any thread waits on you, red when one failed, the working light while
 * any runs. Nothing to report draws no light.
 */
export function projectLight(summary: ProjectThreadSummary | undefined): { tone: LightTone; label: string } | undefined {
  if (!summary) return undefined
  const threads = (n: number) => `${n} thread${n === 1 ? '' : 's'}`
  if (summary.waiting > 0) return { tone: 'waiting', label: `${threads(summary.waiting)} waiting on you` }
  if (summary.failed > 0) return { tone: 'failed', label: `${threads(summary.failed)} failed` }
  if (summary.working > 0) return { tone: 'working', label: `${threads(summary.working)} working` }
  return undefined
}

export const PULL_REQUEST_LABEL: Record<PullRequestState, string> = {
  open: 'Open',
  draft: 'Draft',
  merged: 'Merged',
  closed: 'Closed',
}

/**
 * One mark for a project's pull requests: the state that most needs a look
 * (open, then draft), otherwise the newest one's. The label names each.
 */
export function pullRequestMark(pullRequests: readonly ProjectPullRequest[] | undefined): { state: PullRequestState; label: string } | undefined {
  if (!pullRequests?.length) return undefined
  const state = (['open', 'draft'] as const).find(candidate => pullRequests.some(pr => pr.state === candidate)) ?? pullRequests[0]?.state ?? 'open'
  const label = pullRequests
    .map(pr => `${pr.number !== undefined ? `PR #${pr.number}` : 'Pull request'}: ${PULL_REQUEST_LABEL[pr.state].toLowerCase()}`)
    .join('\n')
  return { state, label }
}

/** Effective state: the live run flag wins over a stale record. */
export function threadState(state: ProjectState, thread: ThreadRecord): ThreadState {
  if (state.running[thread.id] && thread.state !== 'failed') return 'working'
  if (thread.state === 'working' && state.running[thread.id] === false) return 'idle'
  return thread.state
}

export function activeCount(state: ProjectState): number {
  return workerThreads(state).filter(thread => threadState(state, thread) === 'working').length
}

/** One line of plain text from Markdown, for previews. */
export function plainPreview(text: string, max = 180): string {
  const clean = text.replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
