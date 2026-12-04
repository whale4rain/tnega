import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import pg from 'pg'
import type { Context } from '@tnega/core'
import {
  LEASE_MARGIN_MS,
  LEASE_RENEW_MS,
  LEASE_TTL_MS,
  LeaseService,
  processNodeId,
  type ClaimOptions,
  type ClaimResult,
  type LeaseGrant,
  type NodeInfo,
  type NodeRole,
} from '@tnega/leases'
import { poolClient, text, type SqlClient } from './sql.js'

export { poolClient, type PgPoolLike, type SqlClient, type SqlQueryable } from './sql.js'

/**
 * Tables of `ctx.leases` on Postgres (v2 gateway design §2.3). A node row is
 * kept fresh by a heartbeat; a node gone for {@link NODE_STALE_MS} is not
 * listed, and its row is removed later by whichever node notices. Lease rows
 * are never deleted, only expired, so a key's epoch only grows.
 */
const TABLES = [
  `create table if not exists lease_node (
    id text primary key, internal_url text not null default '',
    role text not null check (role in ('gateway','agent','all')),
    started_at timestamptz not null default now(), heartbeat_at timestamptz not null default now(),
    draining boolean not null default false
  )`,
  `create table if not exists lease (
    key text primary key,
    node_id text not null,
    epoch bigint not null,
    until timestamptz not null
  )`,
  `create index if not exists lease_node_id on lease (node_id)`,
  `create index if not exists lease_until on lease (until)`,
]

/** A node that sent no heartbeat for this long is gone. */
export const NODE_STALE_MS = 30_000

export async function bootstrapLeaseTables(sql: SqlClient): Promise<void> {
  await sql.transaction(async tx => {
    await tx.query(`select pg_advisory_xact_lock(7104553554)`)
    for (const statement of TABLES) await tx.query(statement)
  })
}

export interface LeasesPgConfig {
  /** `postgresql://…`; the plugin opens a small pool and closes it with the plugin. */
  url?: string
  /** A client the caller owns (PGlite in tests). Wins over `url`. */
  sql?: SqlClient
  bootstrap?: boolean
  nodeId?: string
  /** Where other processes reach this node; empty for a node with no internal door. */
  internalUrl?: string
  role?: NodeRole
  /** Heartbeat period. Default {@link LEASE_RENEW_MS}; 0 sends one at start only (tests). */
  heartbeatMs?: number
  /** This node's monotonic clock; tests move it. Default `performance.now`. */
  monotonic?: () => number
  /** Subtracted from each granted TTL for the local deadline. Default {@link LEASE_MARGIN_MS}, capped at half the TTL. */
  marginMs?: number
  /**
   * Only read who holds what (a gateway, v2 gateway design §2.4): no node
   * row, no heartbeat, no tables made. `claim`, `renew`, `release` and
   * `setDraining` throw. The gateway's database login may only read.
   */
  readOnly?: boolean
}

function num(row: unknown, column: string): number {
  const value: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, column) : undefined
  if (typeof value === 'number') return value
  if (typeof value === 'string' || typeof value === 'bigint') return Number(value)
  throw new TypeError(`column ${column} is not a number`)
}

function bool(row: unknown, column: string): boolean {
  const value: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, column) : undefined
  return value === true || value === 't'
}

function isRole(value: string): value is NodeRole {
  return value === 'gateway' || value === 'agent' || value === 'all'
}

function nodeFrom(row: unknown, prefix = ''): NodeInfo {
  const role = text(row, `${prefix}role`)
  if (!isRole(role)) throw new TypeError(`node role ${role}`)
  return { id: text(row, `${prefix}id`), internalUrl: text(row, `${prefix}internal_url`), role, draining: bool(row, `${prefix}draining`) }
}

const OWNER = `select l.node_id, l.epoch, n.id as n_id, n.internal_url as n_internal_url, n.role as n_role, n.draining as n_draining
  from lease l left join lease_node n on n.id = l.node_id
  where l.key = $1 and l.until >= now()`

export class PgLeaseService extends LeaseService {
  private readonly clock: () => number

  constructor(ctx: Context, private readonly sql: SqlClient, private readonly config: LeasesPgConfig) {
    super(ctx, config.nodeId ?? processNodeId(hostname(), process.pid, randomBytes(4).toString('hex')))
    this.clock = config.monotonic ?? (() => performance.now())
  }

  private draining = false

  monotonic(): number {
    return this.clock()
  }

  private grant(key: string, epoch: number, sentAt: number, ttlMs: number): LeaseGrant {
    const margin = Math.min(this.config.marginMs ?? LEASE_MARGIN_MS, ttlMs / 2)
    return { key, epoch, deadline: sentAt + ttlMs - margin }
  }

  private writable(action: string): void {
    if (this.config.readOnly) throw new Error(`a read-only lease view cannot ${action}`)
  }

  /** Add or refresh this node's row. */
  async heartbeat(): Promise<void> {
    if (this.config.readOnly) return
    // `draining` is written too, so a row swept while this node was cut off comes back as it was.
    await this.sql.query(
      `insert into lease_node (id, internal_url, role, draining) values ($1, $2, $3, $4)
       on conflict (id) do update set heartbeat_at = now(), internal_url = excluded.internal_url, role = excluded.role, draining = excluded.draining`,
      [this.nodeId, this.config.internalUrl ?? '', this.config.role ?? 'all', this.draining],
    )
    // Nodes gone for long lose their row; their leases expire on their own.
    await this.sql.query(`delete from lease_node where heartbeat_at < now() - ($1::int * interval '1 millisecond') and id <> $2`, [NODE_STALE_MS * 4, this.nodeId])
  }

  async claim(key: string, options: ClaimOptions = {}): Promise<ClaimResult> {
    this.writable('claim')
    return this.claimants.serial(key, async () => {
      // A lease can expire between the claim and the look at its owner; try again a few times.
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await this.claimOnce(key, options)
        if (result) return result
      }
      throw new Error(`lease ${key}: its holder kept changing; try again`)
    })
  }

  private async claimOnce(key: string, options: ClaimOptions): Promise<ClaimResult | undefined> {
    const sentAt = this.monotonic()
    const ttlMs = options.ttlMs ?? LEASE_TTL_MS
    // One statement: two nodes never both win. The same node keeps its epoch while its lease is live.
    const { rows } = await this.sql.query(
      `insert into lease (key, node_id, epoch, until)
       values ($1, $2, 1, now() + ($3::int * interval '1 millisecond'))
       on conflict (key) do update
         set node_id = excluded.node_id,
             epoch = case when lease.node_id = excluded.node_id and lease.until >= now() then lease.epoch else lease.epoch + 1 end,
             until = excluded.until
         where lease.until < now() or lease.node_id = excluded.node_id
       returning epoch`,
      [key, this.nodeId, Math.round(ttlMs)],
    )
    if (rows[0] !== undefined) {
      const grant = this.grant(key, num(rows[0], 'epoch'), sentAt, ttlMs)
      this.claimants.claimed(grant)
      return { held: true, grant }
    }
    const owner = await this.owner(key)
    return owner ? { held: false, owner } : undefined
  }

  async renew(grant: LeaseGrant, options: ClaimOptions = {}): Promise<LeaseGrant | undefined> {
    this.writable('renew')
    const sentAt = this.monotonic()
    const ttlMs = options.ttlMs ?? LEASE_TTL_MS
    const { rows } = await this.sql.query(
      `update lease set until = now() + ($4::int * interval '1 millisecond')
       where key = $1 and node_id = $2 and epoch = $3 and until >= now()
       returning epoch`,
      [grant.key, this.nodeId, grant.epoch, Math.round(ttlMs)],
    )
    return rows[0] === undefined ? undefined : this.grant(grant.key, grant.epoch, sentAt, ttlMs)
  }

  async release(grant: LeaseGrant): Promise<void> {
    this.writable('release')
    await this.claimants.serial(grant.key, async () => {
      // Someone else on this node still uses the lease.
      if (!this.claimants.letGo(grant)) return
      // Expire rather than delete: the next holder's epoch stays higher.
      await this.sql.query(
        `update lease set until = '-infinity' where key = $1 and node_id = $2 and epoch = $3`,
        [grant.key, this.nodeId, grant.epoch],
      )
    })
  }

  async owner(key: string): Promise<{ nodeId: string; epoch: number; node?: NodeInfo } | undefined> {
    const { rows } = await this.sql.query(OWNER, [key])
    const row = rows[0]
    if (row === undefined) return undefined
    const known = typeof row === 'object' && row !== null && Reflect.get(row, 'n_id') !== null
    return { nodeId: text(row, 'node_id'), epoch: num(row, 'epoch'), ...(known ? { node: nodeFrom(row, 'n_') } : {}) }
  }

  async nodes(): Promise<NodeInfo[]> {
    const { rows } = await this.sql.query(
      `select id, internal_url, role, draining from lease_node
       where heartbeat_at >= now() - ($1::int * interval '1 millisecond') order by id`,
      [NODE_STALE_MS],
    )
    return rows.map(row => nodeFrom(row))
  }

  async setDraining(draining: boolean): Promise<void> {
    this.writable('drain')
    this.draining = draining
    await this.sql.query(`update lease_node set draining = $2 where id = $1`, [this.nodeId, draining])
  }

  /** Leave: this node's leases expire and its row goes. Another node may claim them at once. */
  async leave(): Promise<void> {
    if (this.config.readOnly) return
    await this.sql.query(`update lease set until = '-infinity' where node_id = $1`, [this.nodeId])
    await this.sql.query(`delete from lease_node where id = $1`, [this.nodeId])
  }
}

/**
 * Mount: `await ctx.plugin(leasesPg, { url: process.env.DATABASE_URL, role: 'agent', internalUrl })`.
 * The heartbeat stops, the node leaves (its leases free at once), and a pool
 * the plugin opened is closed, with the plugin.
 */
export const leasesPg = {
  name: 'leases-pg',
  async apply(ctx: Context, config: LeasesPgConfig): Promise<void> {
    const pool = config.sql ? undefined : new pg.Pool({ connectionString: config.url, max: 4 })
    // An idle connection that Postgres closes must not crash the server; the pool reconnects on the next query.
    pool?.on('error', error => console.warn(`[leases-pg] lost an idle Postgres connection: ${error.message}`))
    const sql = config.sql ?? (pool ? poolClient(pool) : undefined)
    if (!sql) throw new TypeError('leases-pg needs a url or a sql client')
    let service: PgLeaseService
    try {
      if (config.bootstrap !== false && !config.readOnly) await bootstrapLeaseTables(sql)
      service = new PgLeaseService(ctx, sql, config)
      await service.heartbeat()
    } catch (error) {
      await pool?.end()
      throw error
    }
    const heartbeatMs = config.heartbeatMs ?? LEASE_RENEW_MS
    const timer = heartbeatMs > 0 && !config.readOnly ? setInterval(() => { void service.heartbeat().catch(() => undefined) }, heartbeatMs) : undefined
    timer?.unref()
    ctx.fiber.effect(() => async () => {
      if (timer) clearInterval(timer)
      await service.leave().catch(() => undefined)
      await pool?.end()
    }, 'leases-pg/node')
  },
}

export const name = '@tnega/leases-pg'
