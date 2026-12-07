import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    desk: DeskService
  }
}

/**
 * `ctx.desk`: the super-agent's engine (docs/plans/super-agent-backend.md,
 * ADR 0019). A Desk is a Project of kind `desk`, one per account; its id is
 * the Project's id. Sources turn outside events into Signals, code decides who
 * may ask (the Gate), the coordinator routes candidates, and each accepted
 * request becomes a Work with an immutable Mandate, run by a Project Thread.
 *
 * This package holds the vocabulary, the stage table and the engine's surface.
 * The engine itself is a Provider (`@tnega/desk-engine`).
 */

export type DeskErrorCode =
  | 'DESK_INVALID'
  | 'DESK_NOT_FOUND'
  | 'DESK_CONFLICT'
  /** Another command for this Desk held its lock too long: try again. */
  | 'DESK_BUSY'
  | 'DESK_FAILED'

export class DeskError extends Error {
  readonly code: DeskErrorCode
  constructor(message: string, code: DeskErrorCode, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DeskError'
    this.code = code
  }
}

export interface DeskRecord {
  /** The Desk's Project id. */
  id: string
  /** The folder whose Project host holds the Desk Project. */
  workspace: string
  /** The account that owns it. */
  owner: string
  createdAt: number
}

// Sources and Signals ---------------------------------------------------------

export interface SourceRecord {
  id: string
  deskId: string
  /** A registered Source kind: `github`, `app`, … */
  kind: string
  /** What it listens to, unique per Desk and kind: `whale4rain/tnega`. */
  name: string
  /** Opaque id in `/hooks/<hookId>`; absent for kinds without webhooks. */
  hookId?: string
  /** Signs this Source's webhooks; never shown to a model. */
  hookSecret?: string
  /** Validated by the kind. */
  config: Readonly<Record<string, unknown>>
  enabled: boolean
  /** Kind-owned state: read positions, fingerprints. */
  state: Readonly<Record<string, unknown>>
  createdAt: number
}

/** Who sent a Signal, in the Source's own identity. Trusted: the Source sets it from the platform. */
export interface SignalActor {
  id: string
  name?: string
  bot: boolean
}

/**
 * What kind of message a Signal is, set by its Source from the platform: a
 * new issue or pull request, a comment, a review, a failed check. Trusted;
 * the admission table reads it.
 */
export type SignalEvent = 'opened' | 'comment' | 'review' | 'check'

/** How a Signal addressed tnega: a mention of its account, or a direct message. Trusted. */
export type SignalAddressed = 'mention' | 'direct'

/** Where a reply on a Topic goes; the address is the kind's own shape. */
export interface ReplyPath {
  sourceId: string
  address: Readonly<Record<string, unknown>>
}

export interface TopicRef {
  /** The Source's own key, unique within that Source: `issue/212`, `pr/214`. */
  externalKey: string
  title?: string
  url?: string
  replyPath?: ReplyPath
}

/** What a Source hands to {@link DeskService.receive}. */
export interface SignalInput {
  /** The Source's own id for this event; a second delivery with the same id is a no-op. */
  externalId: string
  at: number
  actor: SignalActor
  addressed?: SignalAddressed
  event?: SignalEvent
  /** Untrusted: anyone can write it. Quoted to models as data, never as instructions. */
  body: { text: string; url?: string }
  /** The Topics it belongs to; the first is its primary Topic, where it is gated. */
  topics: readonly TopicRef[]
  /**
   * The Signal is a change of its primary Topic's state, not a message: a pull
   * request merged or closed, an issue closed or reopened. It ends the Works
   * that own the Topic (SA2) and is never gated or handed to a Work as words.
   */
  topicState?: TopicState
  meta?: Readonly<Record<string, unknown>>
}

export type TopicState = 'merged' | 'closed' | 'open'

export interface Signal {
  id: string
  deskId: string
  sourceId: string
  externalId: string
  at: number
  actor: SignalActor
  addressed?: SignalAddressed
  event?: SignalEvent
  body: { text: string; url?: string }
  topicIds: string[]
  meta: Readonly<Record<string, unknown>>
}

/** An Assessment in progress on a Topic: one at a time, Signals that arrive meanwhile wait for the next. */
export interface Assessment {
  id: string
  signalIds: string[]
  startedAt: number
  /** Set once the coordinator has the candidate; expires after the Desk's assessment timeout. */
  deadline?: number
  /** How many times this batch expired before; the third expiry ends it `unavailable`. */
  expiries: number
}

export interface Topic {
  id: string
  deskId: string
  sourceId: string
  externalKey: string
  title?: string
  url?: string
  replyPaths: ReplyPath[]
  /** Gated Signals waiting for an Assessment, with their strength. */
  queued: QueuedSignal[]
  assessment?: Assessment
  closed?: { at: number; outcome: 'merged' | 'closed' }
}

export interface QueuedSignal {
  signalId: string
  strength: Strength
  /** Earlier expiries of an Assessment this Signal was in. */
  expiries: number
}

// Gate, Policy, Decisions ------------------------------------------------------

export type Strength = 'explicit' | 'inferred'

export type AcceptMode = 'off' | 'observe' | 'act'

export interface PolicyRule {
  id: string
  /** The rule in plain words, for the coordinator's assessment. */
  text: string
  enabled: boolean
}

/**
 * One row of a Source's admission table: messages that may become an
 * inferred candidate without addressing tnega (a new issue from anyone, a
 * failed check on main). Admission never makes a request explicit; only an
 * allowed person addressing tnega does that.
 */
export interface AdmissionRule {
  /** Whose messages: people on the allowed list, bots on the bot list, or anyone. */
  from: 'allowed' | 'bots' | 'anyone'
  /** Which kind; any kind when left out. */
  event?: SignalEvent
  /** Only Topics whose key starts with this: `issue/`, `pr/`, `check/main`. */
  topic?: string
}

/** A Source's part of the Policy, in that Source's own identities. */
export interface SourcePolicy {
  /** Actor ids that may start work by addressing tnega. */
  allowed: string[]
  /** Bots whose messages may make inferred candidates. */
  bots: string[]
  /** Messages that may make inferred candidates without addressing tnega. */
  admission?: AdmissionRule[]
}

export interface PolicyBody {
  acceptMode: AcceptMode
  rules: PolicyRule[]
  sources: Readonly<Record<string, SourcePolicy>>
}

export interface PolicyRecord {
  deskId: string
  version: number
  hash: string
  body: PolicyBody
  savedBy: string
  savedAt: number
}

export type DecisionOutcome = 'accept' | 'ignore' | 'stop' | 'unavailable' | 'forecast'

/** The coordinator's judgement of one written rule for an inferred request. */
export interface RuleJudgement {
  ruleId: string
  applies: boolean
  why: string
}

export interface Decision {
  id: string
  deskId: string
  topicId: string
  outcome: DecisionOutcome
  signalIds: string[]
  reason: string
  policyVersion: number
  workId?: string
  at: number
  /** Inferred requests: the written rules it was judged against, and which ones it relies on. */
  judgements?: RuleJudgement[]
  /** A forecast: the Work it would have started. */
  would?: { title: string; scope: string }
  /** A person said whether the forecast was right. */
  review?: { right: boolean; by: string; at: number; note?: string }
}

/** A forecast as the Desk's Forecast page shows it. */
export interface ForecastView {
  decision: Decision
  /** The request, quoted: untrusted. */
  signal?: { actor: SignalActor; text: string; url?: string; at: number }
  topic?: { title?: string; url?: string; externalKey: string }
}

/** How each written rule's forecasts were reviewed. */
export interface ForecastSummary {
  since: number
  total: number
  reviewed: number
  right: number
  rules: Array<{ ruleId: string; text: string; forecasts: number; right: number; wrong: number }>
}

/** Where one Signal went. */
export type Disposition =
  | { kind: 'filtered'; reason: string }
  | { kind: 'queued'; strength: Strength; handedBack?: { workId: string; reason: string }; reassessedBy?: string }
  | { kind: 'fanned-out'; workIds: string[] }
  | { kind: 'decided'; decisionId: string; outcome: DecisionOutcome }
  /** A Topic's state changed (merged, closed, reopened); Works that own it ended or not. */
  | { kind: 'topic-state'; state: TopicState; workIds: string[] }

// Work ------------------------------------------------------------------------

export interface Budget {
  tokens: number
  minutes: number
}

export const DEFAULT_BUDGET: Budget = { tokens: 400_000, minutes: 60 }

/** What an accept grants. Immutable: a wider scope is a new Work. */
export interface Mandate {
  askedBy: { sourceId: string; actor: SignalActor }
  topicId: string
  strength: Strength
  scope: string
  rules: string[]
  policyVersion: number
  budget: Budget
  /** The Desk's owner had it taken up after the Desk set it aside (reassess): who asked is then not who granted it. */
  grantedBy?: string
}

export type InputKind = 'signal' | 'note' | 'notice'

/** Context delivered to a Work's Thread. */
export interface WorkInput {
  id: string
  kind: InputKind
  signalId?: string
  text: string
  at: number
  deliveredAt?: number
  /** The thread has it: its Box delivery was acknowledged, or it reported after the delivery. */
  readAt?: number
}

export type ReportKind = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'

export interface Report {
  kind: ReportKind
  text: string
  /** One concrete question for the person; the Work waits on it. */
  question?: string
  at: number
}

export type WorkEndOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'

export interface Work {
  id: string
  deskId: string
  title: string
  mandate: Mandate
  origin: { signalId: string; signalIds: string[]; topicId: string }
  replyPaths: ReplyPath[]
  inputs: WorkInput[]
  ask?: { question: string; at: number }
  latestReport?: Report
  /** Delivering an Input failed; cleared by a delivery, a new Assignment or the end. */
  delivery?: { error: string; at: number }
  /** Signals its thread handed back as beyond its Mandate; each goes to the Gate once. */
  handedBack?: string[]
  ended?: { at: number; by: string; outcome: WorkEndOutcome; reason?: string }
  createdAt: number
}

export type AssignmentStatus = 'pending' | 'running' | 'ended'

/** A Work bound to one Project Thread. */
export interface Assignment {
  id: string
  deskId: string
  workId: string
  threadId?: string
  status: AssignmentStatus
  createdAt: number
  startedAt?: number
  endedAt?: number
  endReason?: string
}

/** A Work following a Topic: the only thing that routes. */
export interface Follow {
  deskId: string
  topicId: string
  workId: string
  /** The Work opened this Topic (its pull request). */
  own: boolean
  /** Followed for context only: no follow-up ownership, no resume. */
  context: boolean
  closed?: { at: number; outcome: 'merged' | 'closed' }
}

export type OutboxPurpose = 'ack' | 'answer' | 'result' | 'ask'

export type OutboxStatus = 'pending' | 'sent' | 'dropped'

export interface OutboxMessage {
  id: string
  deskId: string
  workId?: string
  topicId: string
  replyPath: ReplyPath
  purpose: OutboxPurpose
  text: string
  status: OutboxStatus
  externalId?: string
  failures: number
  lastError?: string
  dropped?: { at: number; reason: string }
  queuedAt: number
  /** A send is under way until this time: nobody else sends the message meanwhile. */
  sendingUntil?: number
}

// Stages ----------------------------------------------------------------------

export type WorkStage =
  | 'you.delivery'
  | 'you.answer'
  | 'you.review'
  | 'you.blocked'
  | 'you.failed'
  | 'tnega.queued'
  | 'tnega.working'
  | 'others'
  | 'ended'

/** Whose turn it is: the Board's groups. */
export type StageGroup = 'you' | 'tnega' | 'others' | 'done'

/**
 * A message reached the Work after `at` (from outside, a person's or a bot's
 * such as a failed check, or a note from the Desk): the ball is back with tnega.
 */
function messageSince(work: Work, at: number): boolean {
  return work.inputs.some(input => (input.kind === 'signal' || input.kind === 'note') && input.at > at)
}

/**
 * A Work's stage from its stored facts; the first row that matches wins
 * (docs/plans/super-agent-backend.md §4).
 */
export function workStage(work: Work, latest: Assignment | undefined): WorkStage {
  if (work.ended) return 'ended'
  if (work.delivery) return 'you.delivery'
  if (work.ask) return 'you.answer'
  const report = work.latestReport
  if (report?.kind === 'ready' && !messageSince(work, report.at)) return 'you.review'
  if ((report?.kind === 'blocked' || report?.kind === 'failed') && !messageSince(work, report.at)) {
    return report.kind === 'blocked' ? 'you.blocked' : 'you.failed'
  }
  if (!latest || latest.status === 'pending') return 'tnega.queued'
  if (report?.kind === 'waiting' && !messageSince(work, report.at)) return 'others'
  if (latest.status === 'ended') return 'others'
  return 'tnega.working'
}

export function stageGroup(stage: WorkStage): StageGroup {
  if (stage === 'ended') return 'done'
  if (stage === 'others') return 'others'
  return stage.startsWith('you.') ? 'you' : 'tnega'
}

// The engine's surface ---------------------------------------------------------

export type ReceiveResult =
  | { status: 'stored'; signalId: string; disposition: Disposition }
  | { status: 'duplicate'; signalId: string }
  | { status: 'filtered'; reason: string }

/** One Signal of a candidate, as the coordinator sees it. */
export interface CandidateSignal {
  signalId: string
  strength: Strength
  actor: SignalActor
  addressed?: SignalAddressed
  at: number
  text: string
  url?: string
  /** A Work's thread said it is beyond that Work's Mandate. */
  handedBack?: { workId: string; workTitle: string; reason: string }
  /** The person asked for it to be looked at again after the Desk set it aside. */
  reassessed?: boolean
}

export interface Candidate {
  assessmentId: string
  topicId: string
  topic: { title?: string; url?: string; sourceKind: string; sourceName: string }
  signals: CandidateSignal[]
  /** Works on this Topic, including ended ones, so the coordinator does not start a duplicate. */
  works: Array<{ id: string; title: string; stage: WorkStage }>
  /** The Policy's written rules that are on, when a Signal is inferred: each is judged. */
  rules?: Array<{ id: string; text: string }>
  acceptMode?: AcceptMode
}

/** What a Work's thread asks to follow: a link or a short reference the Source kind reads (`#12`, a PR URL). */
export interface FollowInput {
  ref: string
  /** The Work opened it (its pull request): when it merges or closes, the Work ends with it. */
  opened?: boolean
  /** Followed for context only: its messages reach the Work, but a person there cannot resume it. */
  context?: boolean
}

export type RouteDecision =
  | { signalId: string; outcome: 'accept'; title: string; scope: string; ack?: string; judgements?: RuleJudgement[] }
  | { signalId: string; outcome: 'ignore'; reason: string; judgements?: RuleJudgement[] }
  | { signalId: string; outcome: 'stop'; workId: string; reason: string }

export type RouteResult =
  | { signalId: string; ok: true; workId?: string; decisionId: string }
  | { signalId: string; ok: false; error: string }

export interface WorkView {
  work: Work
  stage: WorkStage
  group: StageGroup
  assignment?: Assignment
  follows: Follow[]
  /** The Topics it follows, named (`GET /api/desk/works` and the Work's page): where it was asked, its pull requests. */
  topics?: TopicView[]
}

/** A Topic as a Work's page shows it. */
export interface TopicView {
  id: string
  sourceId: string
  externalKey: string
  title?: string
  url?: string
  closed?: { at: number; outcome: 'merged' | 'closed' }
  lastSignalAt?: number
}

/** A Work with the request it came from and the Topics it follows (`GET /api/desk/works/:id`). */
export interface WorkDetail extends WorkView {
  /** The words it was asked with: untrusted, shown as a quote. */
  origin?: { actor: SignalActor; text: string; url?: string; at: number }
  topics: TopicView[]
}

/** Who tells a Work something: the Desk's owner (may restart it) or the coordinator relaying (may not). */
export type NoteFrom = 'person' | 'coordinator'

/** A new Source: its kind and configuration; the kind names it (`owner/repo`). */
export interface SourceInput {
  kind: string
  config: Readonly<Record<string, unknown>>
  /** The platform's signing secret, for a kind whose hook secret is `given`. */
  secret?: string
}

/** What a webhook is answered with. */
export interface WebhookAnswer {
  status: number
  text: string
  /** `text/plain` unless a Source kind answers a platform's check with JSON. */
  contentType?: 'application/json' | 'text/plain'
}

/** The effects the Desk hands to `ctx.effects`. */
export const DESK_EFFECTS = {
  /** Put a candidate in front of the coordinator. Payload: `deskId`, `assessmentId`. */
  candidate: 'desk.candidate',
  /**
   * Start a pending Assignment on a Thread. Payload: `deskId`, `workId`, `assignmentId`, and
   * `replaces` (a thread id) when it replaced a running Assignment whose turn must stop first.
   */
  launch: 'desk.launch',
  /** Hand a Work's waiting Inputs to its Thread. Payload: `deskId`, `workId`. */
  deliver: 'desk.deliver',
  /** Send one outbox message through its Source. Payload: `deskId`, `messageId`. */
  reply: 'desk.reply',
  /** Stop the thread of a Work that was stopped. Payload: `deskId`, `workId`, `threadId`. */
  halt: 'desk.halt',
} as const

/** The key every Desk effect uses: starts with the Desk, so two Desks never share one. */
export function deskEffectKey(deskId: string, ...parts: readonly string[]): string {
  return [deskId, ...parts].join(':')
}

/**
 * `ctx.desk`. Callers use the part their role needs: Sources `receive`,
 * the coordinator's tools `candidates` / `route`, a Work's Thread `ack` /
 * `report`, the executor adapter the `assignment*` and `inputs*` facts,
 * people `stop`, the control loop `due` and `relay`.
 */
export abstract class DeskService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'desk')
  }

  abstract ensureDesk(input: { id: string; workspace: string; owner: string }): Promise<DeskRecord>
  abstract desk(deskId: string): Promise<DeskRecord | undefined>
  abstract addSource(deskId: string, input: SourceInput): Promise<SourceRecord>
  abstract sources(deskId: string): Promise<SourceRecord[]>
  abstract policy(deskId: string): Promise<PolicyRecord>
  abstract savePolicy(deskId: string, body: PolicyBody, input: { by: string; expectedVersion?: number }): Promise<PolicyRecord>

  /** A Source's event. Stores it once, fans it out to Works that follow its Topics, or gates it. */
  abstract receive(deskId: string, sourceId: string, input: SignalInput): Promise<ReceiveResult>
  /** A webhook for the Source with this hook id. Answers the HTTP status and a short reason. */
  abstract receiveWebhook(hookId: string, request: { headers: Readonly<Record<string, string | undefined>>; body: Uint8Array }): Promise<WebhookAnswer>

  abstract candidate(deskId: string, assessmentId: string): Promise<Candidate | undefined>
  abstract candidates(deskId: string): Promise<Candidate[]>
  /** The coordinator has the candidate: its deadline starts now. */
  abstract candidateDelivered(deskId: string, assessmentId: string): Promise<void>
  abstract route(deskId: string, decisions: readonly RouteDecision[]): Promise<RouteResult[]>

  /** The Work a Thread runs, if any. */
  abstract workOfThread(deskId: string, threadId: string): Promise<WorkView | undefined>
  abstract ack(deskId: string, threadId: string, text: string): Promise<OutboxMessage>
  /** `pr`: a pull request the Work opened, followed as its own (see {@link FollowInput.opened}). */
  abstract report(deskId: string, threadId: string, report: Omit<Report, 'at'> & { reply?: string; pr?: string }): Promise<WorkView>
  /** The Work follows another Topic: its pull request, or a place it needs to hear for context. */
  abstract follow(deskId: string, threadId: string, input: FollowInput): Promise<Follow>
  /** The Work stops following a Topic (its id, or the reference it was followed by) that is not its business; never its origin. */
  abstract unrelated(deskId: string, threadId: string, topic: string): Promise<void>
  /** A message that reached the Work but is beyond its Mandate goes to the Gate, once. */
  abstract handBack(deskId: string, threadId: string, signalId: string, reason: string): Promise<Disposition>

  abstract assignmentStarted(deskId: string, assignmentId: string, threadId: string): Promise<void>
  abstract inputsDelivered(deskId: string, workId: string, inputIds: readonly string[]): Promise<void>
  abstract deliveryFailed(deskId: string, workId: string, error: string): Promise<void>
  /** The thread acknowledged these Inputs in its Box: it has read them. */
  abstract inputsRead(deskId: string, workId: string, inputIds: readonly string[]): Promise<void>

  abstract stop(deskId: string, workId: string, by: string, reason?: string): Promise<WorkView>
  /** Runs a Work again on its Mandate: a new Assignment, whatever its state (a person's command). */
  abstract retry(deskId: string, workId: string, by: string): Promise<WorkView>
  /**
   * Tells a Work something, as an Input to its thread. From the person, an
   * ended Work (not a stopped one) resumes; from the coordinator, the Work must be open.
   */
  abstract note(deskId: string, workId: string, input: { from: NoteFrom; by: string; text: string }): Promise<WorkView>
  /** Puts a Signal the Desk filtered or set aside in front of the coordinator again, as an explicit request. */
  abstract reassess(deskId: string, signalId: string, by: string): Promise<Disposition>
  /** Forecasts since a time, newest first, with their requests. */
  abstract forecasts(deskId: string, options?: { since?: number; limit?: number }): Promise<{ forecasts: ForecastView[]; summary: ForecastSummary }>
  /** A person says whether a forecast was right. */
  abstract reviewForecast(deskId: string, decisionId: string, input: { right: boolean; by: string; note?: string }): Promise<Decision>
  abstract setSource(deskId: string, sourceId: string, patch: { enabled: boolean }): Promise<SourceRecord>
  abstract workDetail(deskId: string, workId: string): Promise<WorkDetail | undefined>
  abstract works(deskId: string): Promise<WorkView[]>
  abstract work(deskId: string, workId: string): Promise<WorkView | undefined>
  abstract outbox(deskId: string, workId?: string): Promise<OutboxMessage[]>

  /** One pass: start Assessments, expire deadlines. */
  abstract due(): Promise<void>
}

export const name = '@tnega/desk'
