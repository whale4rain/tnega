/**
 * The Desk as the app sees it (docs/plans/super-agent-backend.md §7 "Client
 * API"): wire types for `/api/desk*` and the dock's view model. The server's
 * own types live in `@tnega/desk`; these are the JSON shapes the routes send,
 * kept here so the Web and TUI clients need no server package.
 */

export type DeskWorkStage =
  | 'you.delivery'
  | 'you.answer'
  | 'you.review'
  | 'you.blocked'
  | 'you.failed'
  | 'tnega.queued'
  | 'tnega.working'
  | 'others'
  | 'ended'

/** Whose turn it is: the dock's groups, in the order they are shown. */
export type DeskStageGroup = 'you' | 'tnega' | 'others' | 'done'

export const DESK_GROUPS: readonly DeskStageGroup[] = ['you', 'tnega', 'others', 'done']

export interface DeskActor {
  id: string
  name?: string
  bot: boolean
}

export interface DeskInput {
  id: string
  kind: 'signal' | 'note' | 'notice'
  signalId?: string
  text: string
  at: number
  deliveredAt?: number
  readAt?: number
}

export interface DeskReport {
  kind: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  text: string
  question?: string
  at: number
}

export interface DeskWork {
  id: string
  title: string
  mandate: {
    askedBy: { sourceId: string; actor: DeskActor }
    topicId: string
    strength: 'explicit' | 'inferred'
    scope: string
    /** The written rules an inferred Work was taken on under. */
    rules: string[]
    policyVersion: number
    /** The Desk's owner had it taken up after it was set aside. */
    grantedBy?: string
  }
  origin: { signalId: string; topicId: string }
  inputs: DeskInput[]
  ask?: { question: string; at: number }
  latestReport?: DeskReport
  delivery?: { error: string; at: number }
  ended?: { at: number; by: string; outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'; reason?: string }
  createdAt: number
}

export interface DeskFollow {
  topicId: string
  workId: string
  own: boolean
  context: boolean
  closed?: { at: number; outcome: 'merged' | 'closed' }
}

export interface DeskAssignment {
  id: string
  threadId?: string
  status: 'pending' | 'running' | 'ended'
}

export interface DeskWorkView {
  work: DeskWork
  stage: DeskWorkStage
  group: DeskStageGroup
  assignment?: DeskAssignment
  follows: DeskFollow[]
  /** The Topics it follows, named: where it was asked, and its pull requests. */
  topics?: DeskTopicView[]
}

export interface DeskTopicView {
  id: string
  sourceId: string
  externalKey: string
  title?: string
  url?: string
  closed?: { at: number; outcome: 'merged' | 'closed' }
  /** When the last message on it arrived, if any. */
  lastSignalAt?: number
}

/** `GET /api/desk/works/:id`: a Work with what it came from and what it follows. */
export interface DeskWorkDetail extends DeskWorkView {
  origin?: { actor: DeskActor; text: string; url?: string; at: number }
  topics: DeskTopicView[]
}

export interface DeskSource {
  id: string
  kind: string
  name: string
  config: Readonly<Record<string, unknown>>
  enabled: boolean
  createdAt: number
  hookPath?: string
}

export interface DeskPolicy {
  version: number
  hash: string
  body: {
    acceptMode: 'off' | 'observe' | 'act'
    rules: Array<{ id: string; text: string; enabled: boolean }>
    sources: Readonly<Record<string, { allowed: string[]; bots: string[]; admission?: DeskAdmissionRule[] }>>
  }
  savedBy: string
  savedAt: number
}

/** Where a Signal went (`POST /api/desk/signals/:id/reassess` answers the new one). */
export type DeskDisposition =
  | { kind: 'filtered'; reason: string }
  | { kind: 'queued'; strength: 'explicit' | 'inferred'; handedBack?: { workId: string; reason: string }; reassessedBy?: string }
  | { kind: 'fanned-out'; workIds: string[] }
  | { kind: 'decided'; decisionId: string; outcome: 'accept' | 'ignore' | 'stop' | 'unavailable' | 'forecast' }
  | { kind: 'topic-state'; state: 'merged' | 'closed' | 'open'; workIds: string[] }

/** A row of a Source's admission table: messages that may become inferred requests without a mention. */
export interface DeskAdmissionRule {
  from: 'allowed' | 'bots' | 'anyone'
  event?: 'opened' | 'comment' | 'review' | 'check'
  /** Topic key prefix: `issue/`, `pr/`, `check/main`. */
  topic?: string
}

export interface DeskRuleJudgement {
  ruleId: string
  applies: boolean
  why: string
}

export interface DeskDecision {
  id: string
  topicId: string
  outcome: 'accept' | 'ignore' | 'stop' | 'unavailable' | 'forecast'
  signalIds: string[]
  reason: string
  policyVersion: number
  workId?: string
  at: number
  judgements?: DeskRuleJudgement[]
  would?: { title: string; scope: string }
  review?: { right: boolean; by: string; at: number; note?: string }
}

/** `GET /api/desk/forecast`: what the Desk would have taken on, and how each rule did. */
export interface DeskForecast {
  forecasts: Array<{
    decision: DeskDecision
    signal?: { actor: DeskActor; text: string; url?: string; at: number }
    topic?: { title?: string; url?: string; externalKey: string }
  }>
  summary: {
    since: number
    total: number
    reviewed: number
    right: number
    rules: Array<{ ruleId: string; text: string; forecasts: number; right: number; wrong: number }>
  }
}

/** `GET /api/desk`. */
/** A Source kind this server has; `hookSecret: 'given'` means the person pastes the platform's signing secret. */
export interface DeskSourceKind {
  kind: string
  title: string
  hookSecret?: 'generated' | 'given'
}

export interface DeskSnapshot {
  desk: { id: string; workspace: string; owner: string; createdAt: number }
  sources: DeskSource[]
  policy: DeskPolicy
  /** Older servers leave it out: read that as GitHub alone. */
  kinds?: DeskSourceKind[]
}

/** One group of the dock: whose turn, and the Works in it, the newest first. */
export interface DeskDockGroup {
  group: DeskStageGroup
  works: DeskWorkView[]
}

/** When a Work last changed, for ordering: its end, latest report, latest Input or start. */
export function deskWorkTouched(view: DeskWorkView): number {
  const work = view.work
  return Math.max(work.createdAt, work.ended?.at ?? 0, work.latestReport?.at ?? 0, work.ask?.at ?? 0, ...work.inputs.map(input => input.at))
}

/**
 * The dock: Works grouped by whose turn it is (your turn first, done last),
 * newest change first in each group. Empty groups are left out, and only the
 * `doneLimit` most recent finished Works are kept.
 */
export function deskDock(views: readonly DeskWorkView[], options: { doneLimit?: number } = {}): DeskDockGroup[] {
  const doneLimit = options.doneLimit ?? 20
  const groups: DeskDockGroup[] = []
  for (const group of DESK_GROUPS) {
    const works = views.filter(view => view.group === group).sort((a, b) => deskWorkTouched(b) - deskWorkTouched(a))
    const kept = group === 'done' ? works.slice(0, doneLimit) : works
    if (kept.length > 0) groups.push({ group, works: kept })
  }
  return groups
}

/** Works that need the person now: the number on the Desk's badge. */
export function deskYourTurn(views: readonly DeskWorkView[]): number {
  return views.filter(view => view.group === 'you').length
}
