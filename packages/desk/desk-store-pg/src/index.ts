import pg from 'pg'
import type { Context } from '@tnega/core'
import { DeskError, type Assignment, type Decision, type DecisionOutcome, type DeskRecord, type Disposition, type Follow, type OutboxMessage, type PolicyRecord, type Signal, type SourceRecord, type Topic, type Work } from '@tnega/desk'
import { DeskStore, type AtomicOptions, type DeskEffectRow, type DeskTx } from '@tnega/desk-store'
import * as decode from './decode.js'
import { column, json, millis, poolClient, sqlState, textColumn, type SqlClient, type SqlQueryable } from './sql.js'

export { poolClient, type PgPoolLike, type SqlClient, type SqlQueryable } from './sql.js'

/**
 * The Desk's tables (docs/plans/super-agent-backend.md §6). Every table
 * carries `desk_id`; ids are opaque, and the platform's own names are unique
 * only within one Desk. Each row keeps its whole record in `data`, with the
 * columns that queries need beside it.
 */
const TABLES = [
  `create table if not exists desk (
    id text primary key, data jsonb not null)`,
  `create table if not exists desk_source (
    id text primary key, desk_id text not null, kind text not null, name text not null,
    hook_id text unique, data jsonb not null,
    unique (desk_id, kind, name))`,
  `create table if not exists desk_signal (
    id text primary key, desk_id text not null, source_id text not null, external_id text not null,
    at timestamptz not null, data jsonb not null,
    unique (desk_id, source_id, external_id))`,
  `create table if not exists desk_topic (
    id text primary key, desk_id text not null, source_id text not null, external_key text not null,
    active boolean not null, data jsonb not null,
    unique (desk_id, source_id, external_key))`,
  `create index if not exists desk_topic_active on desk_topic (desk_id) where active`,
  `create table if not exists desk_signal_topic (
    desk_id text not null, topic_id text not null, at timestamptz not null, signal_id text not null, human boolean not null,
    primary key (desk_id, topic_id, at, signal_id))`,
  `create table if not exists desk_disposition (
    signal_id text primary key, desk_id text not null, data jsonb not null)`,
  `create table if not exists desk_policy (
    desk_id text not null, version int not null, data jsonb not null,
    primary key (desk_id, version))`,
  `create table if not exists desk_decision (
    id text primary key, desk_id text not null, topic_id text not null, at timestamptz not null, data jsonb not null)`,
  `create table if not exists desk_work (
    id text primary key, desk_id text not null, open boolean not null, created_at timestamptz not null, data jsonb not null)`,
  `create index if not exists desk_work_open on desk_work (desk_id) where open`,
  `create table if not exists desk_follow (
    desk_id text not null, topic_id text not null, work_id text not null, data jsonb not null,
    primary key (desk_id, topic_id, work_id))`,
  `create index if not exists desk_follow_work on desk_follow (desk_id, work_id)`,
  `create table if not exists desk_assignment (
    id text primary key, desk_id text not null, work_id text not null, thread_id text,
    created_at timestamptz not null, data jsonb not null)`,
  `create index if not exists desk_assignment_work on desk_assignment (desk_id, work_id)`,
  `create index if not exists desk_assignment_thread on desk_assignment (desk_id, thread_id)`,
  `create table if not exists desk_effect (
    desk_id text not null, kind text not null, key text not null, payload jsonb not null,
    created_at timestamptz not null default clock_timestamp(), claimed_until timestamptz,
    primary key (desk_id, kind, key))`,
  `create index if not exists desk_effect_created on desk_effect (created_at)`,
  `create table if not exists desk_outbox (
    id text primary key, desk_id text not null, work_id text, topic_id text not null,
    queued_at timestamptz not null, data jsonb not null)`,
  `create index if not exists desk_outbox_work on desk_outbox (desk_id, work_id)`,
]

/** Creates the tables once; several servers starting together wait for each other. */
export async function bootstrapDeskTables(sql: SqlClient): Promise<void> {
  await sql.transaction(async tx => {
    await tx.query(`select pg_advisory_xact_lock(hashtextextended('tnega:desk-schema', 0))`)
    for (const statement of TABLES) await tx.query(statement)
  })
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function data(rows: readonly unknown[]): Array<Record<string, unknown>> {
  return rows.map(row => json(row, 'data'))
}

function first<T>(rows: readonly unknown[], read: (value: unknown) => T): T | undefined {
  const row = rows[0]
  return row === undefined ? undefined : read(json(row, 'data'))
}

class PgDeskTx implements DeskTx {
  constructor(readonly deskId: string, private readonly sql: SqlQueryable) {}

  private async rows(text: string, params: unknown[]): Promise<unknown[]> {
    return (await this.sql.query(text, params)).rows
  }

  async desk(): Promise<DeskRecord | undefined> {
    return first(await this.rows('select data from desk where id = $1', [this.deskId]), decode.desk)
  }

  async putDesk(record: DeskRecord): Promise<void> {
    await this.sql.query('insert into desk (id, data) values ($1, $2) on conflict (id) do update set data = excluded.data', [record.id, record])
  }

  async source(id: string): Promise<SourceRecord | undefined> {
    return first(await this.rows('select data from desk_source where desk_id = $1 and id = $2', [this.deskId, id]), decode.source)
  }

  async sourceByName(kind: string, name: string): Promise<SourceRecord | undefined> {
    return first(await this.rows('select data from desk_source where desk_id = $1 and kind = $2 and name = $3', [this.deskId, kind, name]), decode.source)
  }

  async sources(): Promise<SourceRecord[]> {
    return data(await this.rows('select data from desk_source where desk_id = $1 order by name', [this.deskId])).map(decode.source)
  }

  async putSource(record: SourceRecord): Promise<void> {
    await this.sql.query(
      `insert into desk_source (id, desk_id, kind, name, hook_id, data) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set name = excluded.name, hook_id = excluded.hook_id, data = excluded.data`,
      [record.id, this.deskId, record.kind, record.name, record.hookId ?? null, record],
    )
  }

  async policy(): Promise<PolicyRecord | undefined> {
    return first(await this.rows('select data from desk_policy where desk_id = $1 order by version desc limit 1', [this.deskId]), decode.policy)
  }

  async policyAt(version: number): Promise<PolicyRecord | undefined> {
    return first(await this.rows('select data from desk_policy where desk_id = $1 and version = $2', [this.deskId, version]), decode.policy)
  }

  async putPolicy(record: PolicyRecord): Promise<void> {
    await this.sql.query('insert into desk_policy (desk_id, version, data) values ($1, $2, $3)', [this.deskId, record.version, record])
  }

  async insertSignal(signal: Signal): Promise<boolean> {
    const rows = await this.rows(
      `insert into desk_signal (id, desk_id, source_id, external_id, at, data) values ($1, $2, $3, $4, $5, $6)
       on conflict (desk_id, source_id, external_id) do nothing returning id`,
      [signal.id, this.deskId, signal.sourceId, signal.externalId, iso(signal.at), signal],
    )
    return rows.length > 0
  }

  async signal(id: string): Promise<Signal | undefined> {
    return first(await this.rows('select data from desk_signal where desk_id = $1 and id = $2', [this.deskId, id]), decode.signal)
  }

  async signalByExternal(sourceId: string, externalId: string): Promise<Signal | undefined> {
    return first(await this.rows('select data from desk_signal where desk_id = $1 and source_id = $2 and external_id = $3', [this.deskId, sourceId, externalId]), decode.signal)
  }

  async topic(id: string): Promise<Topic | undefined> {
    return first(await this.rows('select data from desk_topic where desk_id = $1 and id = $2', [this.deskId, id]), decode.topic)
  }

  async topicByKey(sourceId: string, externalKey: string): Promise<Topic | undefined> {
    return first(await this.rows('select data from desk_topic where desk_id = $1 and source_id = $2 and external_key = $3', [this.deskId, sourceId, externalKey]), decode.topic)
  }

  async putTopic(topic: Topic): Promise<void> {
    const active = topic.queued.length > 0 || topic.assessment !== undefined
    await this.sql.query(
      `insert into desk_topic (id, desk_id, source_id, external_key, active, data) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set active = excluded.active, data = excluded.data`,
      [topic.id, this.deskId, topic.sourceId, topic.externalKey, active, topic],
    )
  }

  async activeTopics(): Promise<Topic[]> {
    return data(await this.rows('select data from desk_topic where desk_id = $1 and active', [this.deskId])).map(decode.topic)
  }

  async lastSignalAt(topicId: string): Promise<number | undefined> {
    const [row] = await this.rows('select max(at) as at from desk_signal_topic where desk_id = $1 and topic_id = $2', [this.deskId, topicId])
    return row !== undefined && column(row, 'at') !== null ? millis(row, 'at') : undefined
  }

  async linkSignalTopic(signalId: string, topicId: string, at: number, human: boolean): Promise<void> {
    await this.sql.query(
      `insert into desk_signal_topic (desk_id, topic_id, at, signal_id, human) values ($1, $2, $3, $4, $5) on conflict do nothing`,
      [this.deskId, topicId, iso(at), signalId, human],
    )
  }

  async disposition(signalId: string): Promise<Disposition | undefined> {
    return first(await this.rows('select data from desk_disposition where desk_id = $1 and signal_id = $2', [this.deskId, signalId]), decode.disposition)
  }

  async putDisposition(signalId: string, disposition: Disposition): Promise<void> {
    await this.sql.query(
      'insert into desk_disposition (signal_id, desk_id, data) values ($1, $2, $3) on conflict (signal_id) do update set data = excluded.data',
      [signalId, this.deskId, disposition],
    )
  }

  async putDecision(decision: Decision): Promise<void> {
    await this.sql.query(
      `insert into desk_decision (id, desk_id, topic_id, at, data) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set data = excluded.data`,
      [decision.id, this.deskId, decision.topicId, iso(decision.at), decision],
    )
  }

  async decision(id: string): Promise<Decision | undefined> {
    return first(await this.rows('select data from desk_decision where desk_id = $1 and id = $2', [this.deskId, id]), decode.decision)
  }

  async decisions(options: { outcome: DecisionOutcome; since: number; limit: number }): Promise<Decision[]> {
    const rows = await this.rows(
      `select data from desk_decision where desk_id = $1 and data->>'outcome' = $2 and at >= $3 order by at desc limit $4`,
      [this.deskId, options.outcome, iso(options.since), options.limit],
    )
    return data(rows).map(decode.decision)
  }

  async work(id: string): Promise<Work | undefined> {
    return first(await this.rows('select data from desk_work where desk_id = $1 and id = $2', [this.deskId, id]), decode.work)
  }

  async putWork(work: Work): Promise<void> {
    await this.sql.query(
      `insert into desk_work (id, desk_id, open, created_at, data) values ($1, $2, $3, $4, $5)
       on conflict (id) do update set open = excluded.open, data = excluded.data`,
      [work.id, this.deskId, work.ended === undefined, iso(work.createdAt), work],
    )
  }

  async works(options: { open?: boolean } = {}): Promise<Work[]> {
    const rows = options.open
      ? await this.rows('select data from desk_work where desk_id = $1 and open order by created_at', [this.deskId])
      : await this.rows('select data from desk_work where desk_id = $1 order by created_at', [this.deskId])
    return data(rows).map(decode.work)
  }

  async follows(topicIds: readonly string[]): Promise<Follow[]> {
    if (topicIds.length === 0) return []
    return data(await this.rows('select data from desk_follow where desk_id = $1 and topic_id = any($2)', [this.deskId, [...topicIds]])).map(decode.follow)
  }

  async followsOf(workId: string): Promise<Follow[]> {
    return data(await this.rows('select data from desk_follow where desk_id = $1 and work_id = $2', [this.deskId, workId])).map(decode.follow)
  }

  async putFollow(follow: Follow): Promise<void> {
    await this.sql.query(
      `insert into desk_follow (desk_id, topic_id, work_id, data) values ($1, $2, $3, $4)
       on conflict (desk_id, topic_id, work_id) do update set data = excluded.data`,
      [this.deskId, follow.topicId, follow.workId, follow],
    )
  }

  async deleteFollow(topicId: string, workId: string): Promise<void> {
    await this.sql.query('delete from desk_follow where desk_id = $1 and topic_id = $2 and work_id = $3', [this.deskId, topicId, workId])
  }

  async assignment(id: string): Promise<Assignment | undefined> {
    return first(await this.rows('select data from desk_assignment where desk_id = $1 and id = $2', [this.deskId, id]), decode.assignment)
  }

  async assignmentsOf(workId: string): Promise<Assignment[]> {
    return data(await this.rows('select data from desk_assignment where desk_id = $1 and work_id = $2 order by created_at', [this.deskId, workId])).map(decode.assignment)
  }

  async assignmentOfThread(threadId: string): Promise<Assignment | undefined> {
    return first(await this.rows('select data from desk_assignment where desk_id = $1 and thread_id = $2 order by created_at desc limit 1', [this.deskId, threadId]), decode.assignment)
  }

  async putAssignment(assignment: Assignment): Promise<void> {
    await this.sql.query(
      `insert into desk_assignment (id, desk_id, work_id, thread_id, created_at, data) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set thread_id = excluded.thread_id, data = excluded.data`,
      [assignment.id, this.deskId, assignment.workId, assignment.threadId ?? null, iso(assignment.createdAt), assignment],
    )
  }

  async outboxMessage(id: string): Promise<OutboxMessage | undefined> {
    return first(await this.rows('select data from desk_outbox where desk_id = $1 and id = $2', [this.deskId, id]), decode.outbox)
  }

  async outbox(workId?: string): Promise<OutboxMessage[]> {
    const rows = workId === undefined
      ? await this.rows('select data from desk_outbox where desk_id = $1 order by queued_at, id', [this.deskId])
      : await this.rows('select data from desk_outbox where desk_id = $1 and work_id = $2 order by queued_at, id', [this.deskId, workId])
    return data(rows).map(decode.outbox)
  }

  async putOutbox(message: OutboxMessage): Promise<void> {
    await this.sql.query(
      `insert into desk_outbox (id, desk_id, work_id, topic_id, queued_at, data) values ($1, $2, $3, $4, $5, $6)
       on conflict (id) do update set data = excluded.data`,
      [message.id, this.deskId, message.workId ?? null, message.topicId, iso(message.queuedAt), message],
    )
  }

  async enqueue(effect: Omit<DeskEffectRow, 'deskId' | 'createdAt'>): Promise<void> {
    await this.sql.query(
      'insert into desk_effect (desk_id, kind, key, payload) values ($1, $2, $3, $4) on conflict do nothing',
      [this.deskId, effect.kind, effect.key, effect.payload],
    )
  }
}

export interface DeskStorePgConfig {
  /** `postgresql://…`; the plugin opens a small pool and closes it with the plugin. */
  url?: string
  /** A client the caller owns (PGlite in tests). Wins over `url`. */
  sql?: SqlClient
  bootstrap?: boolean
  /** How long a command waits for its Desk's lock. Default 5 s. */
  lockTimeoutMs?: number
}

/** How long a relay holds the rows it claimed. */
const RELAY_CLAIM_SECONDS = 30

/** The Postgres error for a lock that was not granted in time. */
const LOCK_NOT_AVAILABLE = '55P03'

class PgDeskStore extends DeskStore {
  constructor(ctx: Context, private readonly sql: SqlClient, private readonly lockTimeoutMs: number) {
    super(ctx)
  }

  async atomic<T>(deskId: string, work: (tx: DeskTx) => Promise<T>, options: AtomicOptions = {}): Promise<T> {
    try {
      return await this.sql.transaction(async tx => {
        if (options.lock !== false) {
          // A blocking lock: commands for one Desk wait for each other, on every server.
          await tx.query(`set local lock_timeout = '${Math.max(1, Math.round(this.lockTimeoutMs))}ms'`)
          await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`tnega:desk:${deskId}`])
        }
        return await work(new PgDeskTx(deskId, tx))
      })
    } catch (error) {
      if (sqlState(error) === LOCK_NOT_AVAILABLE) throw new DeskError(`Desk ${deskId} is busy; try again`, 'DESK_BUSY', { cause: error })
      throw error
    }
  }

  async desks(): Promise<DeskRecord[]> {
    return data((await this.sql.query('select data from desk order by id')).rows).map(decode.desk)
  }

  async sourceByHook(hookId: string): Promise<SourceRecord | undefined> {
    return first((await this.sql.query('select data from desk_source where hook_id = $1', [hookId])).rows, decode.source)
  }

  /**
   * Claims rows first (one statement, `for update skip locked`, a short
   * claim), so two servers relaying at once take different rows; then sends
   * each and deletes it, with no transaction held across the send (the effect
   * queue may share this database connection). A row whose send fails is let
   * go for the next round, and only its own Desk's later rows wait behind it.
   * A server that dies holding a claim loses it after the claim runs out.
   */
  async relayEffects(send: (effect: DeskEffectRow) => Promise<void>, limit = 20): Promise<number> {
    const { rows } = await this.sql.query(
      `update desk_effect set claimed_until = clock_timestamp() + interval '${RELAY_CLAIM_SECONDS} seconds'
        where (desk_id, kind, key) in (
          select desk_id, kind, key from desk_effect
           where claimed_until is null or claimed_until < clock_timestamp()
           order by created_at limit $1 for update skip locked)
        returning desk_id, kind, key, payload, created_at`,
      [limit],
    )
    const effects: DeskEffectRow[] = rows.map(row => ({
      deskId: textColumn(row, 'desk_id'), kind: textColumn(row, 'kind'), key: textColumn(row, 'key'),
      payload: json(row, 'payload'), createdAt: millis(row, 'created_at'),
    })).sort((a, b) => a.createdAt - b.createdAt)
    const stuck = new Set<string>()
    let sent = 0
    for (const effect of effects) {
      const where = [effect.deskId, effect.kind, effect.key]
      if (!stuck.has(effect.deskId)) {
        try {
          await send(effect)
          await this.sql.query('delete from desk_effect where desk_id = $1 and kind = $2 and key = $3', where)
          sent += 1
          continue
        } catch {
          // Its Desk's later rows keep their order behind it; other Desks go on.
          stuck.add(effect.deskId)
        }
      }
      await this.sql.query('update desk_effect set claimed_until = null where desk_id = $1 and kind = $2 and key = $3', where)
    }
    return sent
  }
}

/** Mount: `await ctx.plugin(deskStorePg, { url: process.env.DATABASE_URL })`. */
export const deskStorePg = {
  name: 'desk-store-pg',
  async apply(ctx: Context, config: DeskStorePgConfig): Promise<void> {
    const pool = config.sql ? undefined : new pg.Pool({ connectionString: config.url, max: 4 })
    // An idle connection that Postgres closes must not crash the server; the pool reconnects on the next query.
    pool?.on('error', error => console.warn(`[desk-store-pg] lost an idle Postgres connection: ${error.message}`))
    const sql = config.sql ?? (pool ? poolClient(pool) : undefined)
    if (!sql) throw new TypeError('desk-store-pg needs a url or a sql client')
    try {
      if (config.bootstrap !== false) await bootstrapDeskTables(sql)
    } catch (error) {
      await pool?.end()
      throw error
    }
    new PgDeskStore(ctx, sql, config.lockTimeoutMs ?? 5_000)
    ctx.fiber.effect(() => async () => { await pool?.end() }, 'desk-store-pg/pool')
  },
}

export const name = '@tnega/desk-store-pg'
