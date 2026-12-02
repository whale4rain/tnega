import { Service, type Context } from '@tnega/core'
import type {
  Assignment,
  Decision,
  DecisionOutcome,
  DeskRecord,
  Disposition,
  Follow,
  OutboxMessage,
  PolicyRecord,
  Signal,
  SourceRecord,
  Topic,
  Work,
} from '@tnega/desk'

declare module '@tnega/core' {
  interface ServiceMap {
    deskStore: DeskStore
  }
}

/** One outside action written in a command's transaction; the relay hands it to `ctx.effects`. */
export interface DeskEffectRow {
  deskId: string
  kind: string
  /** Starts with the Desk id (see `deskEffectKey`). */
  key: string
  payload: Readonly<Record<string, unknown>>
  createdAt: number
}

/**
 * Everything one Desk command reads and writes, inside one transaction. A
 * write is visible to later reads of the same transaction and is undone with
 * it. Ids are opaque; the platform's own names are unique only within a Desk.
 */
export interface DeskTx {
  readonly deskId: string
  desk(): Promise<DeskRecord | undefined>
  putDesk(record: DeskRecord): Promise<void>

  source(id: string): Promise<SourceRecord | undefined>
  sourceByName(kind: string, name: string): Promise<SourceRecord | undefined>
  sources(): Promise<SourceRecord[]>
  putSource(record: SourceRecord): Promise<void>

  /** The latest saved version, if any. */
  policy(): Promise<PolicyRecord | undefined>
  /** One saved version: the one a Mandate relied on. */
  policyAt(version: number): Promise<PolicyRecord | undefined>
  putPolicy(record: PolicyRecord): Promise<void>

  /** Stores a Signal; `false` when this Source already has one with its external id. */
  insertSignal(signal: Signal): Promise<boolean>
  signal(id: string): Promise<Signal | undefined>
  signalByExternal(sourceId: string, externalId: string): Promise<Signal | undefined>

  topic(id: string): Promise<Topic | undefined>
  topicByKey(sourceId: string, externalKey: string): Promise<Topic | undefined>
  putTopic(topic: Topic): Promise<void>
  /** Topics with Signals queued or an Assessment in progress. */
  activeTopics(): Promise<Topic[]>
  linkSignalTopic(signalId: string, topicId: string, at: number, human: boolean): Promise<void>
  /** When the latest Signal on a Topic arrived, if any. */
  lastSignalAt(topicId: string): Promise<number | undefined>

  disposition(signalId: string): Promise<Disposition | undefined>
  putDisposition(signalId: string, disposition: Disposition): Promise<void>

  /** Stores a Decision, or replaces it (a review). */
  putDecision(decision: Decision): Promise<void>
  decision(id: string): Promise<Decision | undefined>
  /** Decisions with this outcome made since `since`, newest first. */
  decisions(options: { outcome: DecisionOutcome; since: number; limit: number }): Promise<Decision[]>

  work(id: string): Promise<Work | undefined>
  putWork(work: Work): Promise<void>
  works(options?: { open?: boolean }): Promise<Work[]>

  follows(topicIds: readonly string[]): Promise<Follow[]>
  followsOf(workId: string): Promise<Follow[]>
  putFollow(follow: Follow): Promise<void>
  deleteFollow(topicId: string, workId: string): Promise<void>

  assignment(id: string): Promise<Assignment | undefined>
  assignmentsOf(workId: string): Promise<Assignment[]>
  assignmentOfThread(threadId: string): Promise<Assignment | undefined>
  putAssignment(assignment: Assignment): Promise<void>

  outboxMessage(id: string): Promise<OutboxMessage | undefined>
  outbox(workId?: string): Promise<OutboxMessage[]>
  putOutbox(message: OutboxMessage): Promise<void>

  /** Writes an outside action for the relay; the same kind and key twice is one row. */
  enqueue(effect: Omit<DeskEffectRow, 'deskId' | 'createdAt'>): Promise<void>
}

export interface AtomicOptions {
  /**
   * Take the Desk's lock (default). Commands that write take it, so commands
   * for one Desk run one at a time across server instances; a read that only
   * looks may skip it.
   */
  lock?: boolean
}

/**
 * `ctx.deskStore`: where Desks keep their state. One Provider per state
 * kind (Postgres on a server). The engine is the only writer.
 */
export abstract class DeskStore extends Service {
  constructor(ctx: Context) {
    super(ctx, 'deskStore')
  }

  /**
   * Runs `work` in one transaction for one Desk. With the lock, a command
   * that waits longer than the Provider's lock timeout fails with
   * `DeskError('DESK_BUSY')`, which callers treat as retryable.
   */
  abstract atomic<T>(deskId: string, work: (tx: DeskTx) => Promise<T>, options?: AtomicOptions): Promise<T>

  /** Every Desk, for the control loop's pass. */
  abstract desks(): Promise<DeskRecord[]>

  /** The Source a webhook URL names, on whichever Desk it is. */
  abstract sourceByHook(hookId: string): Promise<SourceRecord | undefined>

  /**
   * Hands up to `limit` stored effects, oldest first, to `send`, deleting each
   * once `send` returns. Two relays at the same time take different rows.
   * At least once: a relay that dies after `send` leaves its rows to be sent
   * again, so the effect queue (keyed by kind and key) and every handler
   * behind it must take a repeat. A row whose `send` throws stays for the
   * next round, and so do the later rows of its Desk; other Desks go on.
   * Answers how many were sent.
   */
  abstract relayEffects(send: (effect: DeskEffectRow) => Promise<void>, limit?: number): Promise<number>
}

export const name = '@tnega/desk-store'
