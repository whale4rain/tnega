import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { availableParallelism, hostname } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { Service, type Context } from '@tnega/core'
import type { AccountService } from '@tnega/accounts'
import type { DaemonLink } from '@tnega/daemon-protocol'
import type { DaemonRegistry } from '@tnega/daemons'
import { startEgressProxy, type EgressPolicy, type EgressProxy, type KeyPairPem } from '@tnega/egress-proxy'
import { DEFAULT_SETUP_HOSTS, ENVIRONMENT_FILE, GITHUB_TOKEN_SECRET, egressCredentials, githubCredentials, parseEnvironment, type Environment } from '@tnega/environment'
import { leaseKeys, processNodeId, type LeaseGrant, type LeaseService } from '@tnega/leases'
import { MachineError, type BoxIsolation, type BoxNetwork, type BoxResources, type BoxSpec, type MachineService } from '@tnega/machine'
import { field, flag, millis, optionalText, poolClient, text, type SqlClient, type SqlQueryable } from './sql.js'
import { LeasedLink } from './leased-link.js'
import { BoxMeter, METER_TABLES, MeteredLink, type BoxMetrics } from './meter.js'
import { SlotGate } from './slots.js'

export { poolClient, type PgPoolLike, type SqlClient, type SqlQueryable } from './sql.js'
export { LeasedLink, type LeasedLinkOptions } from './leased-link.js'
export { SlotGate } from './slots.js'
export { BoxMeter, MeteredLink, BOX_PHASES, type MeteredLinkHooks, type SlotWaitSummary, type BoxMetrics, type BoxPhase, type BoxPhaseTotals, type BoxTransition, type BoxTransitionKind, type TransitionSummary } from './meter.js'

declare module '@tnega/core' {
  interface ServiceMap {
    machinePool: MachinePool
  }
}

/**
 * `ctx.machinePool`: the server's boxes, one per account and workspace. A run
 * that works in a box asks for a lease: the pool finds the box, starts or
 * resumes it through `ctx.machines`, mints the box's daemon token, waits for
 * that daemon in `ctx.daemons`, and hands back its link. When the last lease
 * on a box ends, the box pauses after an idle time; a box paused for long is
 * stopped and its row removed. A host runs at most `maxRunning` boxes: a new
 * one pauses the least recently used idle box first, or is refused.
 *
 * Tokens: every start mints a new daemon device token. A box that resumes
 * from a checkpoint still holds its old one; whichever token connects is
 * kept and the other is revoked, so each box has exactly one live token, and
 * stopping a box revokes it. The egress token works the same way.
 *
 * Rows (`machine`, `machine_session`) live in the server's Postgres, so a
 * restarted server finds its running boxes and their daemons reconnect.
 */

export interface MachinePoolConfig {
  /** `postgresql://…`; the pool opens a small pg pool and closes it with the plugin. */
  url?: string
  /** A client the caller owns (PGlite in tests). Wins over `url`. */
  sql?: SqlClient
  bootstrap?: boolean
  /** Where a box's daemon dials: `wss://…/daemon`, or `ws://<host address>:<port>/daemon` on the same host. */
  serverUrl: string
  /**
   * The daemon may dial `serverUrl` over plain `ws://`. Only for a server
   * reached over the box's own link to this host (gVisor): the traffic never
   * leaves the machine.
   */
  plainServer?: boolean
  template: string
  isolation?: BoxIsolation
  resources?: BoxResources
  /** Default `egress` when `egress` is given, else `none`. */
  network?: 'egress' | 'none' | 'open'
  egress?: PoolEgress
  /** Mount the server's workspace folder in the box (Providers on this host). Default true. */
  hostWorkspace?: boolean
  /** Pause a box this long after its last lease ends. Default 10 minutes. */
  idlePauseMs?: number
  /** Stop and forget a box paused this long. Default 7 days. */
  reclaimAfterMs?: number
  /**
   * Which daemon a box starts: `node` (`tnega daemon`, default) or `go`
   * (`tnega-daemon`, the Go build, when the template has it). Both speak the
   * same protocol; the box's start script picks by `TNEGA_DAEMON_IMPL`.
   */
  daemon?: 'node' | 'go'
  /**
   * Most boxes running on this host at once, whatever their size. Default 3
   * when no `memoryBudgetMb` is given, else no count cap.
   */
  maxRunning?: number
  /**
   * Memory this host gives boxes, in MiB (§3.2): a box starts or resumes only
   * if the memory limits of the host's running and starting boxes, its own
   * included, fit. The hard budget; boxes waiting for the model still hold
   * their memory.
   */
  memoryBudgetMb?: number
  /**
   * Boxes that may run a tool call at once, about one per vCPU (§3.2). Soft: a
   * call waits for a slot. Default the number of CPUs.
   */
  activeSlots?: number
  /** How long a started box has to connect its daemon. Default 90 s. */
  connectTimeoutMs?: number
  /** How often idle boxes are reclaimed. Default 10 minutes. */
  sweepMs?: number
  /** This box host's name in `box_host`: the boxes started here count against its `maxRunning`. Default the OS host name. */
  host?: string
  /** How long a lease row lives without a renewal; a dead node's leases stop keeping boxes awake after this. Default 30 s. */
  leaseTtlMs?: number
  /** How often to look for boxes idle past `idlePauseMs`, whichever node let go of them last. Default 30 s. */
  idleSweepMs?: number
  /**
   * Freeze a running box this long after its last daemon call ends, when no
   * call, background process or open stream holds it, and thaw it on the next
   * call (v2 box scheduling §3.5: a doze, milliseconds each way). Only for a
   * Provider that can freeze and a daemon that announces `doze`. `false` turns
   * it off. Default 1 s.
   */
  dozeAfterMs?: number | false
  /** How often the box meter writes its numbers. Default one minute. */
  metricsFlushMs?: number
  /** The meter's clock, for tests. Default `Date.now`. */
  now?: () => number
  /** The workspace's remembered secrets, for the keys the egress proxy adds. */
  rememberedSecrets?: (workspace: string) => Promise<Readonly<Record<string, string>>>
}

export interface PoolEgress {
  /** Where the proxy listens on this host. */
  listen: { host: string; port: number }
  /** The IPv4 address a box reaches the proxy at. */
  advertise: string
  /** The CA boxes trust for the hosts the proxy adds keys to. Keep it across restarts. */
  root: KeyPairPem
  /** Hosts every box may reach. Default: the package registries and GitHub. */
  allow?: readonly string[]
}

export interface MachineLease {
  machineId: string
  /** The device the box's daemon signed in as. */
  deviceId: string
  link: DaemonLink
  /** The workspace's path inside the box. */
  workspacePath: string
  /** End this lease; the box pauses once no lease is left and it has been idle. */
  release(): void
}

export interface MachineRow {
  id: string
  accountId: string
  workspace: string
  /** Which of the workspace's boxes: `''` for the person's own runs, `thread:<id>` for a Project thread. */
  scope: string
  provider: string
  ref?: string
  state: 'cold' | 'running' | 'paused'
  specHash: string
  deviceId?: string
  lastUsed: number
}

export type MachinePoolErrorCode = 'POOL_FULL' | 'DAEMON_TIMEOUT' | 'BOX_ELSEWHERE' | 'BOX_PAUSING'

export class MachinePoolError extends Error {
  override name = 'MachinePoolError'
  constructor(message: string, readonly code: MachinePoolErrorCode) {
    super(message)
  }
}

/** Where every box has its workspace. */
export const BOX_WORKSPACE = '/workspace'
const WORKSPACE_PATH = BOX_WORKSPACE

const TABLES = [
  `create table if not exists machine (
    id uuid primary key, account_id uuid not null, workspace text not null,
    provider text not null, ref text,
    state text not null default 'cold' check (state in ('cold','running','paused')),
    spec_hash text not null default '', device_id uuid, egress_hash text,
    created_at timestamptz not null default now(), last_used timestamptz not null default now()
  )`,
  // A workspace has a box for the person's own runs and one per Project thread (M4).
  `alter table machine add column if not exists scope text not null default ''`,
  `alter table machine drop constraint if exists machine_account_id_workspace_key`,
  `create unique index if not exists machine_account_workspace_scope on machine (account_id, workspace, scope)`,
  // v2 gateway §2.7: what was in one process's memory is in Postgres, so several nodes can share the pool.
  // `idle_since`: when the last lease on the box ended (null while one is held).
  `alter table machine add column if not exists idle_since timestamptz`,
  // `host`: the box host it runs on; `starting_until`: a start in progress holds its place under the host's cap.
  `alter table machine add column if not exists host text not null default ''`,
  `alter table machine add column if not exists starting_until timestamptz`,
  // A pause in progress (the Provider call runs outside any transaction): new leases wait for it.
  `alter table machine add column if not exists pausing_until timestamptz`,
  // One row per lease, renewed by the node that holds it: a box is busy while it has a live one.
  // The memory limit a box was started with, for the host's memory budget (§3.2).
  `alter table machine add column if not exists memory_mb int not null default 0`,
  // The device a box being started will dial with, before it is the box's `device_id`:
  // a gateway finds a box daemon's node by either (v2 gateway §2.6).
  `alter table machine add column if not exists next_device_id uuid`,
  `create table if not exists machine_lease (
    id uuid primary key, machine_id uuid not null references machine on delete cascade,
    holder text not null, until timestamptz not null
  )`,
  `create index if not exists machine_lease_machine on machine_lease (machine_id, until)`,
  // A box host: locking its row is what makes "is there room, then take it" one step across nodes.
  `create table if not exists box_host (
    id text primary key, kind text not null,
    capacity jsonb not null default '{}', heartbeat_at timestamptz not null default now(),
    draining boolean not null default false
  )`,
  `create table if not exists machine_session (
    machine_id uuid not null references machine on delete cascade,
    workspace text not null, session_id text not null,
    last_run timestamptz not null default now(),
    primary key (machine_id, session_id)
  )`,
]

/**
 * The lease key of the box a daemon device belongs to (v2 gateway §2.6): a
 * gateway splices a box's daemon to the node that owns this key, and that
 * node takes the daemon only while it owns it. Undefined for a daemon that is
 * no box's (a person's laptop), or before the pool's tables exist.
 */
export async function boxKeyOfDaemon(sql: SqlQueryable, deviceId: string): Promise<string | undefined> {
  return (await boxOfDaemon(sql, deviceId))?.key
}

/** {@link boxKeyOfDaemon}, with the box's workspace. A database error other than a missing table throws. */
export async function boxOfDaemon(sql: SqlQueryable, deviceId: string): Promise<{ key: string; workspace: string } | undefined> {
  if (!/^[0-9a-f-]{36}$/iu.test(deviceId)) return undefined
  let rows: unknown[]
  try {
    rows = (await sql.query(
      `select account_id, workspace, scope from machine where device_id = $1::uuid or next_device_id = $1::uuid limit 1`,
      [deviceId],
    )).rows
  } catch (error) {
    // No box table (no boxes on this server yet): no daemon is a box's.
    if (Reflect.get(error instanceof Error ? error : {}, 'code') === '42P01') return undefined
    throw error
  }
  const row = rows[0]
  if (row === undefined) return undefined
  const workspace = text(row, 'workspace')
  return { key: leaseKeys.box(text(row, 'account_id'), workspace, text(row, 'scope')), workspace }
}

export async function bootstrapMachineTables(sql: SqlClient): Promise<void> {
  await sql.transaction(async tx => {
    await tx.query(`select pg_advisory_xact_lock(7104553552)`)
    for (const statement of [...TABLES, ...METER_TABLES]) await tx.query(statement)
  })
}

const COLUMNS = `id::text as id, account_id::text as account_id, workspace, scope, provider, ref, state, spec_hash, device_id::text as device_id, egress_hash, last_used, coalesce(idle_since, last_used) as idle_since`

/** What a box's memory limit counts as when its spec names none: the gVisor Provider's default. */
export const DEFAULT_BOX_MEMORY_MB = 768

/** A box some node holds a lease on right now (`m` is the machine row). */
const LIVE_LEASE = `exists (select 1 from machine_lease l where l.machine_id = m.id and l.until > now())`
/** How long a pause may take before new leases stop waiting for it. */
const PAUSE_TIMEOUT_MS = 120_000
const MS = (param: string): string => `(${param}::double precision * interval '1 millisecond')`

function isState(value: string): value is MachineRow['state'] {
  return value === 'cold' || value === 'running' || value === 'paused'
}

type StoredRow = MachineRow & { egressHash?: string; idleSince: number }

function rowFrom(row: unknown): StoredRow {
  const state = text(row, 'state')
  if (!isState(state)) throw new TypeError(`machine state ${state}`)
  const ref = optionalText(row, 'ref')
  const deviceId = optionalText(row, 'device_id')
  const egressHash = optionalText(row, 'egress_hash')
  return {
    id: text(row, 'id'),
    accountId: text(row, 'account_id'),
    workspace: text(row, 'workspace'),
    scope: text(row, 'scope'),
    provider: text(row, 'provider'),
    state,
    specHash: text(row, 'spec_hash'),
    lastUsed: millis(row, 'last_used'),
    idleSince: millis(row, 'idle_since'),
    ...(ref ? { ref } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(egressHash ? { egressHash } : {}),
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export class MachinePool extends Service {
  private readonly sql: SqlClient
  private readonly machines: MachineService
  private readonly daemons: DaemonRegistry
  private readonly accounts: AccountService
  /** This node's lease rows, per box. Whether a box is busy is the database's answer, over every node. */
  private readonly held = new Map<string, Set<string>>()
  /** Boxes this node owns (`ctx.leases`, key `box:…`): only the owner starts, pauses or stops one. */
  private readonly owned = new Map<string, LeaseGrant>()
  private readonly fallbackNode = processNodeId(hostname(), process.pid, randomBytes(4).toString('hex'))
  private renewTimer: NodeJS.Timeout | undefined
  /** Database writes nobody waits for (a lease's release); dispose waits for them. */
  private readonly background = new Set<Promise<unknown>>()
  private idleSweep: NodeJS.Timeout | undefined
  private readonly idleTimers = new Map<string, NodeJS.Timeout>()
  private readonly locks = new Map<string, Promise<unknown>>()
  /** Egress policies by the SHA-256 of their token. */
  private readonly policies = new Map<string, EgressPolicy>()
  /** Boxes frozen between calls (a doze), with the link that was told. */
  private readonly frozen = new Map<string, { ref: string; link: MeteredLink }>()
  private readonly dozeTimers = new Map<string, NodeJS.Timeout>()
  /** Freezes and thaws of one box run one after another. */
  private readonly dozeChains = new Map<string, Promise<unknown>>()
  /** The metered link a box's daemon is on now. */
  private readonly current = new Map<string, MeteredLink>()
  /** Background processes and open streams per box, kept across reconnects of its daemon. */
  private readonly boxHolds = new Map<string, Set<string>>()
  /** One metered wrapper per daemon link, so a link keeps its identity across leases. */
  private readonly metered = new WeakMap<DaemonLink, MeteredLink>()
  private flushTimer: NodeJS.Timeout | undefined
  private disposed: Promise<void> | undefined
  /** Time per phase and transition latencies; it changes nothing the pool does. */
  readonly meter: BoxMeter
  /** This host's active slots, shared by every box's link. */
  readonly slots: SlotGate
  proxy: EgressProxy | undefined

  constructor(ctx: Context, private readonly config: MachinePoolConfig, sql: SqlClient) {
    super(ctx, 'machinePool')
    this.sql = sql
    this.machines = ctx.get('machines')
    this.daemons = ctx.get('daemons')
    this.accounts = ctx.get('accounts')
    this.meter = new BoxMeter(config.now)
    this.slots = new SlotGate(config.activeSlots ?? availableParallelism())
  }

  private get leases(): LeaseService | undefined {
    return this.ctx.get('leases')
  }

  private get holder(): string {
    return this.leases?.nodeId ?? this.fallbackNode
  }

  private get host(): string {
    return this.config.host ?? hostname()
  }

  private get leaseTtlMs(): number {
    return this.config.leaseTtlMs ?? 30_000
  }

  private localLeases(id: string): number {
    return this.held.get(id)?.size ?? 0
  }

  /**
   * Make this node the box's owner, or learn that another node is. Without
   * `ctx.leases` (one process) this node owns every box.
   */
  private async own(row: Pick<MachineRow, 'id' | 'accountId' | 'workspace' | 'scope'>): Promise<boolean> {
    const leases = this.leases
    if (!leases) return true
    const current = this.owned.get(row.id)
    if (current && leases.valid(current)) return true
    // This claim is over; another one on this node (the owner guard) may still hold the lease.
    if (current) await leases.release(current).catch(() => undefined)
    const result = await leases.claim(leaseKeys.box(row.accountId, row.workspace, row.scope))
    if (!result.held) return false
    this.owned.set(row.id, result.grant)
    return true
  }

  /** Whether another node holds the box's lease now: its state is that node's to change. */
  private async ownedElsewhere(row: Pick<MachineRow, 'accountId' | 'workspace' | 'scope'>): Promise<boolean> {
    const leases = this.leases
    if (!leases) return false
    const owner = await leases.owner(leaseKeys.box(row.accountId, row.workspace, row.scope)).catch(() => undefined)
    return owner !== undefined && owner.nodeId !== leases.nodeId
  }

  /** Let another node own the box (it is paused or gone). */
  private async disown(id: string): Promise<void> {
    const grant = this.owned.get(id)
    this.owned.delete(id)
    if (grant) await this.leases?.release(grant).catch(() => undefined)
  }

  /** Keep this node's lease rows and box ownerships alive. */
  async renewLeases(): Promise<void> {
    const ids = [...this.held.values()].flatMap(set => [...set])
    if (ids.length) {
      await this.sql.query(`update machine_lease set until = now() + ${MS('$2')} where id = any($1::uuid[])`, [ids, this.leaseTtlMs])
    }
    const leases = this.leases
    if (!leases) return
    for (const [id, grant] of [...this.owned]) {
      const renewed = await leases.renew(grant).catch(() => grant)
      // Lost: another node may own the box now. Act on it no more until it is won again.
      if (renewed) this.owned.set(id, renewed)
      else this.lost(id)
    }
  }

  /**
   * This node no longer owns the box: no doze, and a link it froze is let go
   * (closed, so its daemon dials again and lands on the box's owner, who thaws it).
   */
  private lost(id: string): void {
    this.owned.delete(id)
    this.cancelDoze(id)
    const entry = this.frozen.get(id)
    if (entry) {
      this.unfreeze(id)
      entry.link.close('this server no longer runs the box')
    }
  }

  /** Forget a freeze (the box was paused, stopped or thawed elsewhere) and let its link count silence again. */
  private unfreeze(id: string): void {
    const entry = this.frozen.get(id)
    if (!entry) return
    this.frozen.delete(id)
    entry.link.wake()
  }

  private holdsOf(id: string): Set<string> {
    let holds = this.boxHolds.get(id)
    if (!holds) this.boxHolds.set(id, holds = new Set())
    return holds
  }

  /** Start the timers that keep leases alive and pause idle boxes. */
  startTimers(): void {
    this.renewTimer = setInterval(() => { void this.renewLeases().catch(() => undefined) }, Math.max(10, Math.floor(this.leaseTtlMs / 3)))
    this.renewTimer.unref()
    this.idleSweep = setInterval(() => { void this.pauseIdle().catch(() => undefined) }, this.config.idleSweepMs ?? 30_000)
    this.idleSweep.unref()
  }

  /** What the meter has seen: time per phase per box, transition latencies, duty cycle. */
  metrics(): BoxMetrics {
    return this.meter.metrics()
  }

  /** Write the meter's numbers to `box_phase` and `box_transition`, every minute and on dispose. */
  async flushMetrics(): Promise<void> {
    await this.meter.flush(this.sql)
  }

  /** Start writing the meter's numbers every `everyMs`. */
  startMetrics(everyMs: number): void {
    if (this.flushTimer) clearInterval(this.flushTimer)
    this.flushTimer = setInterval(() => { void this.flushMetrics().catch(() => undefined) }, everyMs)
    this.flushTimer.unref()
  }

  private meteredLink(id: string, link: DaemonLink): DaemonLink {
    let metered = this.metered.get(link)
    if (!metered) {
      metered = new MeteredLink(link, {
        beforeCall: () => {
          this.cancelDoze(id)
          return this.frozen.has(id) || this.dozeChains.has(id) ? this.serialDoze(id, () => this.thaw(id)) : undefined
        },
        onHolds: () => this.dozeLater(id),
        onStart: () => this.meter.callStarted(id),
        onEnd: () => {
          this.meter.callEnded(id)
          this.dozeLater(id)
        },
        slots: this.slots,
        onSlotWait: (ms, waited) => this.meter.slotWaited(ms, waited),
      }, this.holdsOf(id))
      this.metered.set(link, metered)
      const made = metered
      link.onClose(() => {
        if (this.current.get(id) !== made) return
        this.current.delete(id)
        this.frozen.delete(id)
        this.cancelDoze(id)
      })
    }
    this.current.set(id, metered)
    return metered
  }

  private cancelDoze(id: string): void {
    const timer = this.dozeTimers.get(id)
    if (timer) clearTimeout(timer)
    this.dozeTimers.delete(id)
  }

  /** Whether the box may doze now: this node owns it, nothing runs in it and nothing holds it. */
  private canDoze(id: string): MeteredLink | undefined {
    if (this.disposed || this.config.dozeAfterMs === false || !this.machines.freeze || !this.machines.thaw) return undefined
    const leases = this.leases
    const grant = this.owned.get(id)
    if (leases && (!grant || !leases.valid(grant))) return undefined
    const link = this.current.get(id)
    if (!link || link.closed || !link.capabilities.doze || this.frozen.has(id)) return undefined
    if (link.pendingCount > 0 || this.meter.inflight(id) > 0 || link.holdCount > 0) return undefined
    return link
  }

  /** Freeze the box after `dozeAfterMs` unless a call or a hold comes first. */
  private dozeLater(id: string): void {
    if (this.disposed) return
    this.cancelDoze(id)
    if (!this.canDoze(id)) return
    const timer = setTimeout(() => {
      this.dozeTimers.delete(id)
      void this.serialDoze(id, () => this.freeze(id)).catch(() => undefined)
    }, typeof this.config.dozeAfterMs === 'number' ? this.config.dozeAfterMs : 1_000)
    timer.unref()
    this.dozeTimers.set(id, timer)
  }

  private serialDoze<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.dozeChains.get(id) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.dozeChains.set(id, run)
    const clear = (): void => { if (this.dozeChains.get(id) === run) this.dozeChains.delete(id) }
    run.then(clear, clear)
    return run
  }

  /** The epoch to fence a Provider call with: only while this node may still act on the box (its local deadline is ahead). */
  private fence(id: string): { epoch: number } | undefined {
    const grant = this.owned.get(id)
    if (!grant || (this.leases && !this.leases.valid(grant))) return undefined
    return { epoch: grant.epoch }
  }

  private static stale(error: unknown): boolean {
    return error instanceof MachineError && error.code === 'STALE_EPOCH'
  }

  private async freeze(id: string): Promise<void> {
    const link = this.canDoze(id)
    if (!link || !this.machines.freeze) return
    const row = await this.row(id)
    if (row?.state !== 'running' || !row.ref) return
    // A call may have begun while the row was read, or the box changed hands.
    if (!this.canDoze(id) || this.dozeTimers.has(id)) return
    const fence = this.fence(id)
    if (this.leases && !fence) return
    // Tell the daemon first, so its own timer does not count the frozen time.
    link.doze()
    const began = performance.now()
    try {
      await this.machines.freeze(row.ref, fence)
    } catch (error) {
      link.wake()
      // Another node acted on the box with a higher epoch: it is that node's now, and so is its daemon.
      if (MachinePool.stale(error)) {
        this.lost(id)
        link.close('this server no longer runs the box')
      }
      return
    }
    this.frozen.set(id, { ref: row.ref, link })
    this.meter.transition(id, 'freeze', performance.now() - began)
  }

  private async thaw(id: string): Promise<void> {
    const entry = this.frozen.get(id)
    if (!entry || !this.machines.thaw) return
    let fence = this.fence(id)
    // Past this node's local deadline: claim the box again before touching it (the store may still say it is ours).
    if (this.leases && !fence) {
      const row = await this.row(id)
      if (row && await this.own(row).catch(() => false)) fence = this.fence(id)
    }
    // Not this node's box any more: its owner thaws it; this link is let go.
    if (this.leases && !fence) {
      this.lost(id)
      return
    }
    const began = performance.now()
    try {
      await this.machines.thaw(entry.ref, fence)
    } catch (error) {
      if (MachinePool.stale(error)) this.lost(id)
      throw error
    }
    this.frozen.delete(id)
    entry.link.wake()
    this.meter.transition(id, 'thaw', performance.now() - began)
  }

  /** The lease key of the box this daemon device belongs to ({@link boxKeyOfDaemon}). */
  keyOfDaemon(deviceId: string): Promise<string | undefined> {
    return boxKeyOfDaemon(this.sql, deviceId)
  }

  /** The box this daemon device belongs to: its key and workspace ({@link boxOfDaemon}). */
  boxOfDaemon(deviceId: string): Promise<{ key: string; workspace: string } | undefined> {
    return boxOfDaemon(this.sql, deviceId)
  }

  /** Whether the box is frozen between calls right now. */
  dozing(id: string): boolean {
    return this.frozen.has(id)
  }

  private get network(): 'egress' | 'none' | 'open' {
    return this.config.network ?? (this.config.egress ? 'egress' : 'none')
  }

  /** Hash of what a box is built from; a change starts the box again instead of resuming it. */
  private specHash(workspace: string): string {
    return sha256(JSON.stringify({
      template: this.config.template,
      isolation: this.config.isolation ?? 'gvisor',
      network: this.network,
      proxy: this.config.egress?.advertise ?? '',
      server: this.config.serverUrl,
      host: this.config.hostWorkspace === false ? '' : workspace,
    })).slice(0, 32)
  }

  /** The egress policy for a box token, read by the proxy on every connection. */
  egressPolicy(token: string): EgressPolicy | undefined {
    return this.policies.get(sha256(token))
  }

  private async environment(workspace: string): Promise<Environment | undefined> {
    if (this.config.hostWorkspace === false) return undefined
    const raw = await readFile(join(workspace, ENVIRONMENT_FILE), 'utf8').catch(() => undefined)
    return raw === undefined ? undefined : parseEnvironment(raw)
  }

  /** The keys the egress proxy adds for a workspace's boxes, and the secret names they come from. */
  private async credentialsFor(workspace: string, environment: Environment | undefined): Promise<{ credentials: NonNullable<EgressPolicy['credentials']>; names: string[] }> {
    if (!this.config.rememberedSecrets) return { credentials: [], names: [] }
    const secrets = await this.config.rememberedSecrets(workspace)
    let credentials: NonNullable<EgressPolicy['credentials']> = []
    const names = new Set<string>()
    if (environment?.network.credentials.length) {
      const resolved = egressCredentials(environment, Object.entries(secrets).map(([name, value]) => ({ name, value })))
      credentials = resolved.credentials
      // Only a credential the proxy really adds gets a placeholder; one
      // missing a secret is left out whole, with the secrets it does have.
      for (const name of resolved.used) names.add(name)
    }
    // A remembered GITHUB_TOKEN lets git and gh in the box reach GitHub, unless the environment says otherwise for that host.
    const token = secrets[GITHUB_TOKEN_SECRET]
    if (token) {
      const own = new Set(credentials.map(credential => credential.host))
      const github = githubCredentials(token).filter(credential => !own.has(credential.host))
      credentials = [...credentials, ...github]
      if (github.length) names.add(GITHUB_TOKEN_SECRET)
    }
    return { credentials, names: [...names].sort() }
  }

  private async policyFor(row: Pick<MachineRow, 'id' | 'workspace'>): Promise<EgressPolicy> {
    const environment = await this.environment(row.workspace).catch(() => undefined)
    const allow = [...new Set([...(this.config.egress?.allow ?? DEFAULT_SETUP_HOSTS), ...environment?.network.allow ?? []])]
    const { credentials } = await this.credentialsFor(row.workspace, environment)
    return { name: `box ${row.id.slice(0, 8)}`, allow, credentials }
  }

  /**
   * The secrets the egress proxy adds to a workspace's box requests. Commands
   * in the box get a placeholder for each in place of the value, so a tool
   * that wants the variable set (`gh`, an SDK) starts, and the proxy puts
   * the real key on the request. Empty when the box has no egress proxy.
   */
  async proxiedSecrets(workspace: string): Promise<string[]> {
    if (this.network !== 'egress') return []
    const environment = await this.environment(workspace).catch(() => undefined)
    return (await this.credentialsFor(workspace, environment)).names
  }

  /**
   * Read the keys of every box that may run again, so a secret saved or
   * removed while a box runs reaches its proxy at once instead of at the next
   * resume. Cheap: a few boxes per host.
   */
  async refreshPolicies(): Promise<void> {
    if (this.network !== 'egress') return
    // One pass at a time: two overlapping passes could let the slower one
    // write a key back after the faster one dropped it. A change during a
    // pass asks for one more pass, which reads the store afresh.
    this.refreshAgain = true
    if (!this.refreshing) {
      this.refreshing = (async () => {
        try {
          while (this.refreshAgain) {
            this.refreshAgain = false
            await this.refreshOnce()
          }
        } finally {
          this.refreshing = undefined
        }
      })()
    }
    return this.refreshing
  }

  private refreshing: Promise<void> | undefined
  private refreshAgain = false

  private async refreshOnce(): Promise<void> {
    const { rows } = await this.sql.query(`select ${COLUMNS} from machine where state <> 'cold' and egress_hash is not null`)
    for (const raw of rows) {
      const row = rowFrom(raw)
      if (!row.egressHash || !this.policies.has(row.egressHash)) continue
      const policy = await this.policyFor(row)
      // A box stopped meanwhile has no policy left to replace.
      if (this.policies.has(row.egressHash)) this.policies.set(row.egressHash, policy)
    }
  }

  /** Load the policies of boxes that may still run, and note boxes that stopped while the server was away. */
  async restore(): Promise<void> {
    // Rows from before boxes named their host ran here: one host per database then.
    await this.sql.query(`update machine set host = $1 where host = '' and provider = $2`, [this.host, this.machines.kind])
    const { rows } = await this.sql.query(`select ${COLUMNS}, host as box_host from machine where state <> 'cold'`)
    for (const raw of rows) {
      const row = rowFrom(raw)
      if (row.egressHash) this.policies.set(row.egressHash, await this.policyFor(row))
      // A box that mounts its host's folder runs on that host: this host's Provider cannot see another's.
      const boxHost = optionalText(raw, 'box_host')
      const here = !this.mountsHostWorkspace || !boxHost || boxHost === this.host
      const status = row.state === 'running' && row.ref && here ? await this.machines.status(row.ref) : undefined
      // A box frozen when its server stopped runs again: nobody knows when its next call comes.
      // Only its owner thaws it (with the fence); another node's box is that node's to thaw.
      if (status === 'frozen' && row.ref && await this.own(row).catch(() => false)) {
        try {
          await this.machines.thaw?.(row.ref, this.fence(row.id))
          this.unfreeze(row.id)
        } catch (error) {
          console.warn(`[tnega] could not thaw box ${row.id.slice(0, 8)} after a restart:`, error)
        }
      }
      // Gone (exited or missing) is cold; a frozen box is alive, and so is any box another node owns.
      if (status !== undefined && status !== 'running' && status !== 'frozen' && !await this.ownedElsewhere(row)) {
        await this.setState(row.id, 'cold')
        continue
      }
      this.meter.state(row.id, row.state)
      if (row.state === 'running' && !this.localLeases(row.id)) {
        // A box that ran when the server stopped pauses on the same clock as before.
        this.pauseWhenIdle(row.id, row.idleSince + this.idleMs - Date.now())
      }
    }
  }

  private async locked<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(work)
    this.locks.set(id, run)
    try {
      return await run
    } finally {
      if (this.locks.get(id) === run) this.locks.delete(id)
    }
  }

  private async setState(id: string, state: MachineRow['state'], tx: SqlQueryable = this.sql): Promise<void> {
    await tx.query(`update machine set state = $2 where id = $1::uuid`, [id, state])
    this.meter.state(id, state)
  }

  /**
   * Whether a box mounts the workspace folder on this host. When it does not
   * (E2B), the box's own volume holds the work, and whoever shows files reads
   * them in the box.
   */
  get mountsHostWorkspace(): boolean {
    return this.config.hostWorkspace !== false
  }

  /** The Provider's kind (`gvisor`, `e2b`), for an admin page. */
  get provider(): string {
    return this.machines.kind
  }

  /** Most boxes this host runs at once. */
  /** The count cap on running boxes, if there is one (none when only a memory budget is set). */
  get maxRunning(): number | undefined {
    return this.config.maxRunning ?? (this.config.memoryBudgetMb === undefined ? 3 : undefined)
  }

  /** The memory budget for this host's boxes, in MiB, if one is set. */
  get memoryBudgetMb(): number | undefined {
    return this.config.memoryBudgetMb
  }

  async row(id: string): Promise<StoredRow | undefined> {
    const { rows } = await this.sql.query(`select ${COLUMNS} from machine where id = $1::uuid`, [id])
    return rows[0] === undefined ? undefined : rowFrom(rows[0])
  }

  async list(): Promise<MachineRow[]> {
    const { rows } = await this.sql.query(`select ${COLUMNS} from machine order by last_used desc`)
    return rows.map(rowFrom)
  }

  /**
   * The box for an account's workspace, running and connected, with a lease
   * on it. `scope` picks one of the workspace's boxes: a Project thread has
   * its own (`thread:<id>`), so its commands and processes are its own and it
   * pauses on its own.
   */
  async acquire(input: { accountId: string; workspace: string; scope?: string; sessionId?: string; signal?: AbortSignal }): Promise<MachineLease> {
    const { rows } = await this.sql.query(
      `insert into machine (id, account_id, workspace, scope, provider) values ($1::uuid, $2::uuid, $3, $4, $5)
       on conflict (account_id, workspace, scope) do update set provider = excluded.provider
       returning ${COLUMNS}`,
      [randomUUID(), input.accountId, input.workspace, input.scope ?? '', this.machines.kind],
    )
    const machine = rowFrom(rows[0])
    const id = machine.id
    // Ownership first: a node that does not own the box touches nothing of it.
    if (!await this.own(machine)) {
      throw new MachinePoolError(`box ${id.slice(0, 8)} is run by another server node`, 'BOX_ELSEWHERE')
    }
    let leaseId: string
    try {
      leaseId = await this.insertLease(id, input.signal)
    } catch (error) {
      await this.disownIfDone(id)
      throw error
    }
    const mine = this.held.get(id) ?? new Set<string>()
    mine.add(leaseId)
    this.held.set(id, mine)
    this.meter.leases(id, mine.size)
    const timer = this.idleTimers.get(id)
    if (timer) clearTimeout(timer)
    this.idleTimers.delete(id)
    try {
      const { deviceId, link } = await this.locked(id, async () => {
        // A pause may have let the key go while this lease waited for it: win it again before resuming.
        if (!await this.own(machine)) {
          throw new MachinePoolError(`box ${id.slice(0, 8)} is run by another server node`, 'BOX_ELSEWHERE')
        }
        return await this.ensureRunning(id, input.signal)
      })
      await this.sql.query(`update machine set last_used = now() where id = $1::uuid`, [id])
      if (input.sessionId) {
        await this.sql.query(
          `insert into machine_session (machine_id, workspace, session_id) values ($1::uuid, $2, $3)
           on conflict (machine_id, session_id) do update set last_run = now()`,
          [id, input.workspace, input.sessionId],
        )
      }
      let released = false
      return {
        machineId: id,
        deviceId,
        link: this.meteredLink(id, link),
        workspacePath: WORKSPACE_PATH,
        release: () => {
          if (released) return
          released = true
          this.leave(id, leaseId)
        },
      }
    } catch (error) {
      this.leave(id, leaseId)
      await Promise.all([...this.background])
      await this.disownIfDone(id)
      throw error
    }
  }

  /**
   * Add a lease row under the machine row's lock, so a pause deciding on the
   * same row either sees it or finished first. A pause in progress makes it
   * wait (the Provider call runs outside the transaction).
   */
  private async insertLease(id: string, signal?: AbortSignal): Promise<string> {
    const leaseId = randomUUID()
    const giveUp = Date.now() + PAUSE_TIMEOUT_MS
    for (;;) {
      signal?.throwIfAborted()
      const inserted = await this.sql.transaction(async tx => {
        const { rows } = await tx.query(
          `select pausing_until > now() as pausing from machine where id = $1::uuid for update`,
          [id],
        )
        if (rows[0] !== undefined && flag(rows[0], 'pausing')) return false
        await tx.query(
          `insert into machine_lease (id, machine_id, holder, until) values ($1::uuid, $2::uuid, $3, now() + ${MS('$4')})`,
          [leaseId, id, this.holder, this.leaseTtlMs],
        )
        await tx.query(`update machine set idle_since = null where id = $1::uuid`, [id])
        return true
      })
      if (inserted) return leaseId
      if (Date.now() > giveUp) throw new MachinePoolError(`box ${id.slice(0, 8)} is still pausing; try again`, 'BOX_PAUSING')
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  /** Give up owning a box this node holds no lease on and does not run (a start that failed). */
  private async disownIfDone(id: string): Promise<void> {
    if (this.localLeases(id) || !this.owned.has(id)) return
    const row = await this.row(id).catch(() => undefined)
    if (row?.state !== 'running') await this.disown(id)
  }

  /**
   * The box for an account's workspace if it runs and its daemon is
   * connected right now; undefined otherwise. It neither starts nor resumes
   * a box and does not reset its idle clock, so something that only looks
   * (the Workbench, which asks every few seconds) never keeps a box awake.
   * The lease's `release` does nothing.
   */
  async peek(input: { accountId: string; workspace: string; scope?: string }): Promise<MachineLease | undefined> {
    const { rows } = await this.sql.query(
      `select ${COLUMNS} from machine where account_id = $1::uuid and workspace = $2 and scope = $3`,
      [input.accountId, input.workspace, input.scope ?? ''],
    )
    const row = rows[0] === undefined ? undefined : rowFrom(rows[0])
    if (row?.state !== 'running' || !row.deviceId) return undefined
    const live = this.daemons.get(row.deviceId)
    if (!live) return undefined
    return { machineId: row.id, deviceId: live.deviceId, link: this.meteredLink(row.id, live.link), workspacePath: WORKSPACE_PATH, release: () => undefined }
  }

  /**
   * A link to a scope's box that outlives single leases: it holds a lease
   * while calls run and lets go when they stop, so the box pauses while the
   * agent waits and resumes on its next call. For a Project thread's agent.
   */
  async leasedLink(input: { accountId: string; workspace: string; scope: string; idleMs?: number }): Promise<LeasedLink> {
    return await LeasedLink.open({
      acquire: () => this.acquire({ accountId: input.accountId, workspace: input.workspace, scope: input.scope }),
      ...(input.idleMs === undefined ? {} : { idleMs: input.idleMs }),
    })
  }

  /** Stop and forget one scope's box, if it has one (a Project thread that was deleted). */
  async stopScope(input: { accountId: string; workspace: string; scope: string }): Promise<void> {
    const { rows } = await this.sql.query(
      `select id::text as id from machine where account_id = $1::uuid and workspace = $2 and scope = $3`,
      [input.accountId, input.workspace, input.scope],
    )
    for (const row of rows) await this.stop(text(row, 'id'))
  }

  private leave(id: string, leaseId: string): void {
    const mine = this.held.get(id)
    mine?.delete(leaseId)
    const left = mine?.size ?? 0
    if (!left) this.held.delete(id)
    this.meter.leases(id, left)
    this.later(async () => {
      await this.sql.query(`delete from machine_lease where id = $1::uuid`, [leaseId])
      // Idle from now, unless another lease (on any node) still holds the box.
      const { rows } = await this.sql.query(
        `update machine m set last_used = now(), idle_since = now() where id = $1::uuid and not ${LIVE_LEASE} returning id`,
        [id],
      )
      if (rows.length && !this.localLeases(id)) this.pauseWhenIdle(id, this.idleMs)
    })
  }

  private later(work: () => Promise<void>): void {
    const task = work().catch(() => undefined)
    this.background.add(task)
    void task.finally(() => this.background.delete(task))
  }

  private get idleMs(): number {
    return this.config.idlePauseMs ?? 10 * 60_000
  }

  /** Pause the box after `delayMs` unless a lease comes first. */
  private pauseWhenIdle(id: string, delayMs: number): void {
    const previous = this.idleTimers.get(id)
    if (previous) clearTimeout(previous)
    const timer = setTimeout(() => {
      this.idleTimers.delete(id)
      if (!this.localLeases(id)) void this.pauseIfIdle(id).catch(() => undefined)
    }, Math.max(0, delayMs))
    timer.unref()
    this.idleTimers.set(id, timer)
  }

  private async ensureRunning(id: string, signal?: AbortSignal): Promise<{ deviceId: string; link: DaemonLink }> {
    const row = await this.row(id)
    if (!row) throw new MachineError(`machine ${id} is gone`, 'MACHINE_FAILED')
    const live = row.deviceId ? this.daemons.get(row.deviceId) : undefined
    if (row.state === 'running' && live) return { deviceId: live.deviceId, link: live.link }
    await this.makeRoom(id)
    try {
      return await this.startBox(row, signal)
    } finally {
      await this.sql.query(`update machine set starting_until = null where id = $1::uuid`, [id]).catch(() => undefined)
    }
  }

  private async startBox(row: StoredRow, signal?: AbortSignal): Promise<{ deviceId: string; link: DaemonLink }> {
    const id = row.id
    const minted = await this.accounts.createDevice(row.accountId, { kind: 'daemon', name: `box ${id.slice(0, 8)}` }, row.accountId)
    const egressToken = randomBytes(32).toString('base64url')
    const egressHash = sha256(egressToken)
    // Before the box runs: a gateway routes its daemon by this device as soon as it dials.
    await this.sql.query(`update machine set next_device_id = $2::uuid where id = $1::uuid`, [id, minted.principal.device.id])
    if (this.network === 'egress') this.policies.set(egressHash, await this.policyFor(row))
    const network = this.boxNetwork(egressToken)
    const specHash = this.specHash(row.workspace)
    const spec: BoxSpec = {
      template: this.config.template,
      daemon: { serverUrl: this.config.serverUrl, token: minted.token },
      workspacePath: WORKSPACE_PATH,
      ...(this.config.hostWorkspace === false ? {} : { hostWorkspace: row.workspace }),
      env: {
        ...(this.config.plainServer ? { TNEGA_DAEMON_ALLOW_WS: '1' } : {}),
        ...(this.config.daemon === 'go' ? { TNEGA_DAEMON_IMPL: 'go' } : {}),
        // A push without a key fails at once instead of waiting for a password nobody types.
        GIT_TERMINAL_PROMPT: '0',
      },
      ...(this.config.resources ? { resources: this.config.resources } : {}),
      network,
      isolation: this.config.isolation ?? 'gvisor',
      labels: { 'dev.tnega.machine': id, 'dev.tnega.account': row.accountId },
      specHash,
    }
    const forget = async (): Promise<void> => {
      await this.accounts.revokeDevice(row.accountId, minted.principal.device.id).catch(() => false)
      await this.sql.query(`update machine set next_device_id = null where id = $1::uuid`, [id]).catch(() => undefined)
      this.policies.delete(egressHash)
    }
    // From asking the Provider to the daemon being connected: what a person waits for.
    const began = performance.now()
    let ref: string
    try {
      ref = (await this.machines.start(id, spec)).ref
    } catch (error) {
      if (!(error instanceof MachineError && error.code === 'MACHINE_SPEC_CHANGED' && error.ref)) {
        await forget()
        throw error
      }
      // Built from an older spec. The work is in the workspace on this host (or the
      // box's own volume, which a Provider keeps across a stop only if it can), so
      // stop the old box and start a new one.
      await this.machines.stop(error.ref)
      ref = (await this.machines.start(id, spec)).ref
    }
    await this.sql.query(`update machine set ref = $2, state = 'running', spec_hash = $3 where id = $1::uuid`, [id, ref, specHash])
    this.meter.state(id, 'running')
    // A box resumed from a checkpoint dials with its old token; a new one with the new token.
    const candidates = [minted.principal.device.id, ...(row.deviceId ? [row.deviceId] : [])]
    const timeoutMs = this.config.connectTimeoutMs ?? 90_000
    let connected
    try {
      connected = await Promise.any(candidates.map(deviceId => this.daemons.wait(deviceId, timeoutMs, signal)))
    } catch {
      await this.machines.stop(ref).catch(() => undefined)
      await this.setState(id, 'cold')
      await forget()
      throw new MachinePoolError(`box ${id.slice(0, 8)} started but its daemon did not connect within ${Math.round(timeoutMs / 1000)} s`, 'DAEMON_TIMEOUT')
    }
    const resumed = connected.deviceId !== minted.principal.device.id
    this.meter.transition(id, resumed ? 'resume' : 'start', performance.now() - began)
    // A new box runs none of the old one's processes.
    if (!resumed) this.boxHolds.delete(id)
    if (resumed) {
      await forget()
      // The resumed box keeps its egress token: read its keys again, so a secret saved while it was paused counts.
      if (this.network === 'egress' && row.egressHash) this.policies.set(row.egressHash, await this.policyFor(row))
    } else {
      if (row.deviceId) {
        await this.accounts.revokeDevice(row.accountId, row.deviceId).catch(() => false)
        this.daemons.disconnect(row.deviceId, 'replaced by a new box')
      }
      if (row.egressHash) this.policies.delete(row.egressHash)
      await this.sql.query(`update machine set device_id = $2::uuid, egress_hash = $3 where id = $1::uuid`, [id, connected.deviceId, this.network === 'egress' ? egressHash : null])
    }
    await this.sql.query(`update machine set next_device_id = null where id = $1::uuid`, [id])
    return { deviceId: connected.deviceId, link: connected.link }
  }

  private boxNetwork(token: string): BoxNetwork {
    const network = this.network
    if (network === 'open') return { mode: 'open' }
    if (network === 'none') return { mode: 'none' }
    const egress = this.config.egress
    if (!egress || !this.proxy) throw new MachineError('egress boxes need the egress proxy', 'SANDBOX_UNAVAILABLE')
    const port = 'port' in this.proxy.address ? this.proxy.address.port : egress.listen.port
    return {
      mode: 'egress',
      egress: {
        proxyUrl: `http://${egress.advertise}:${port}`,
        proxyAddresses: [egress.advertise],
        token,
        caCertificate: this.proxy.caCertificate,
      },
    }
  }

  private get boxMemoryMb(): number {
    return this.config.resources?.memoryMb ?? DEFAULT_BOX_MEMORY_MB
  }

  /**
   * Take a place on this host for `forId`: under the count cap (`maxRunning`)
   * and the memory budget (`memoryBudgetMb`), pausing the least recently used
   * idle boxes first; refuse when what is left is busy. Counting and taking
   * the place happen under the `box_host` row's lock, so two starts on any
   * nodes never both take the last place.
   */
  private async makeRoom(forId: string): Promise<void> {
    const budget = this.config.memoryBudgetMb
    const max = this.maxRunning ?? Infinity
    const need = this.boxMemoryMb
    if (budget !== undefined && need > budget) {
      throw new MachinePoolError(`a box needs ${need} MiB and this host gives boxes ${budget} MiB`, 'POOL_FULL')
    }
    let refusal = ''
    // Idle boxes this node could not pause (another node owns them, or one just took a lease).
    const unpausable = new Set<string>()
    for (let attempt = 0; attempt < 3; attempt++) {
      const victims = await this.sql.transaction(async tx => {
        await tx.query(
          `insert into box_host (id, kind) values ($1, $2) on conflict (id) do update set heartbeat_at = now()`,
          [this.host, this.machines.kind],
        )
        await tx.query(`select id from box_host where id = $1 for update`, [this.host])
        const { rows } = await tx.query(
          `select m.id::text as id, m.state, ${LIVE_LEASE} as busy, coalesce(nullif(m.memory_mb, 0), $3)::int as memory_mb from machine m
           where m.host = $1 and m.id <> $2::uuid and (m.state = 'running' or m.starting_until > now())
           order by m.last_used asc`,
          [this.host, forId, need],
        )
        const boxes = rows.map(row => ({
          id: text(row, 'id'),
          idle: text(row, 'state') === 'running' && !flag(row, 'busy') && !unpausable.has(text(row, 'id')),
          memoryMb: Number(field(row, 'memory_mb')),
        }))
        // Pause the oldest idle boxes until both budgets fit, if they can.
        let count = boxes.length
        let memory = boxes.reduce((sum, box) => sum + box.memoryMb, 0)
        const fits = (): boolean => count + 1 <= max && (budget === undefined || memory + need <= budget)
        const chosen: string[] = []
        for (const box of boxes) {
          if (fits()) break
          if (!box.idle) continue
          chosen.push(box.id)
          count--
          memory -= box.memoryMb
        }
        if (!fits()) {
          refusal = budget === undefined
            ? `this host already runs ${boxes.length} boxes, all of them busy; try again when one is free`
            : `this host's boxes use ${boxes.reduce((sum, box) => sum + box.memoryMb, 0)} of ${budget} MiB and are busy; try again when one is free`
          return undefined
        }
        if (chosen.length) return chosen
        await tx.query(
          `update machine set host = $2, memory_mb = $4, starting_until = now() + ${MS('$3')} where id = $1::uuid`,
          [forId, this.host, (this.config.connectTimeoutMs ?? 90_000) + 30_000, need],
        )
        return []
      })
      if (!victims) break
      if (!victims.length) return
      for (const victim of victims) {
        if (!await this.tryPause(victim)) unpausable.add(victim)
      }
    }
    throw new MachinePoolError(refusal || 'this host has no room for another box; try again when one is free', 'POOL_FULL')
  }

  /** Pause a box: memory and processes kept where the Provider can, its daemon's token kept for the resume. */
  async pause(id: string): Promise<void> {
    await this.pauseWhen(id, '')
  }

  /** {@link pause}, saying whether the box was paused. */
  private async tryPause(id: string): Promise<boolean> {
    return await this.pauseWhen(id, '').catch(() => false)
  }

  /**
   * Pause the box if it has been idle for `idlePauseMs` (the idle clock and the
   * sweep). A box let go by a node that died has no `idle_since`: it has been
   * idle since its last lease ran out.
   */
  private async pauseIfIdle(id: string): Promise<boolean> {
    return await this.pauseWhen(id,
      `and coalesce(m.idle_since, (select max(l.until) from machine_lease l where l.machine_id = m.id), m.last_used) <= now() - ${MS('$2')}`,
      [this.idleMs])
  }

  /**
   * Pause a box nobody (on any node) holds a lease on. The decision is made
   * under the machine row's lock, with the lease check in its own statement
   * (a fresh snapshot after the lock, so a lease committed while we waited is
   * seen). It marks the box pausing and commits; new leases wait for the mark,
   * and the Provider call runs with no connection held.
   */
  private async pauseWhen(id: string, condition: string, params: unknown[] = []): Promise<boolean> {
    return await this.locked(id, async () => {
      if (this.localLeases(id)) return false
      const row = await this.row(id)
      if (!row || row.state !== 'running' || !row.ref) return false
      if (!await this.own(row)) return false
      const ref = await this.sql.transaction(async tx => {
        const { rows: locked } = await tx.query(
          `select ref from machine where id = $1::uuid and state = 'running' and (pausing_until is null or pausing_until < now()) for update`,
          [id],
        )
        const found = locked[0] === undefined ? undefined : optionalText(locked[0], 'ref')
        if (!found) return undefined
        const { rows: idle } = await tx.query(`select 1 from machine m where m.id = $1::uuid and not ${LIVE_LEASE} ${condition}`, [id, ...params])
        if (!idle.length) return undefined
        await tx.query(`update machine set pausing_until = now() + ${MS('$2')} where id = $1::uuid`, [id, PAUSE_TIMEOUT_MS])
        return found
      })
      if (!ref) return false
      // A doze in progress settles first; the Provider lets a frozen box run before its checkpoint.
      this.cancelDoze(id)
      await this.dozeChains.get(id)?.catch(() => undefined)
      this.unfreeze(id)
      try {
        const began = performance.now()
        await this.machines.pause(ref, this.fence(id)).catch((error: unknown) => {
          if (MachinePool.stale(error)) this.lost(id)
          throw error
        })
        this.meter.transition(id, 'pause', performance.now() - began)
        await this.sql.query(`update machine set state = 'paused' where id = $1::uuid`, [id])
        this.meter.state(id, 'paused')
        // Let the key go before leases waiting on the mark wake up: whoever resumes the box claims it afresh.
        await this.disown(id)
      } finally {
        await this.sql.query(`update machine set pausing_until = null where id = $1::uuid`, [id]).catch(() => undefined)
      }
      return true
    })
  }

  /** Pause this host's boxes that have been idle long enough, whichever node let go of them. Returns how many. */
  async pauseIdle(): Promise<number> {
    // Expired lease rows are the idle clock of boxes whose node died: keep them past the idle time.
    await this.sql.query(`delete from machine_lease where until < now() - ${MS('$1')}`, [Math.max(3_600_000, this.idleMs + 60_000)])
    const { rows } = await this.sql.query(
      `select m.id::text as id from machine m
       where m.state = 'running' and m.host = $1 and not ${LIVE_LEASE}
         and coalesce(m.idle_since, (select max(l.until) from machine_lease l where l.machine_id = m.id), m.last_used) <= now() - ${MS('$2')}`,
      [this.host, this.idleMs],
    )
    let paused = 0
    for (const row of rows) {
      if (await this.pauseIfIdle(text(row, 'id')).catch(() => false)) paused++
    }
    return paused
  }

  /** Stop a box for good: workspace volume gone (a host folder stays), token revoked, row removed. */
  async stop(id: string): Promise<void> {
    await this.locked(id, async () => {
      const row = await this.row(id)
      if (!row) return
      if (!await this.own(row)) {
        throw new MachinePoolError(`box ${id.slice(0, 8)} is run by another server node`, 'BOX_ELSEWHERE')
      }
      if (row.ref) {
        const began = performance.now()
        await this.machines.stop(row.ref, this.fence(id))
        this.meter.transition(id, 'stop', performance.now() - began)
      }
      if (row.deviceId) {
        await this.accounts.revokeDevice(row.accountId, row.deviceId).catch(() => false)
        this.daemons.disconnect(row.deviceId, 'box stopped')
      }
      const { rows } = await this.sql.query(`delete from machine where id = $1::uuid returning egress_hash`, [id])
      const hash = rows[0] === undefined ? undefined : optionalText(rows[0], 'egress_hash')
      if (hash) this.policies.delete(hash)
      this.held.delete(id)
      this.unfreeze(id)
      this.cancelDoze(id)
      // Its processes and streams went with it.
      this.boxHolds.delete(id)
      await this.disown(id)
      this.meter.forget(id)
    })
  }

  /** Stop boxes nobody used for `reclaimAfterMs`. Returns how many went. */
  async reclaim(now = Date.now()): Promise<number> {
    const before = new Date(now - (this.config.reclaimAfterMs ?? 7 * 24 * 3_600_000)).toISOString()
    const { rows } = await this.sql.query(`select ${COLUMNS} from machine m where last_used < $1::timestamptz and not ${LIVE_LEASE}`, [before])
    let stopped = 0
    for (const row of rows.map(rowFrom)) {
      if (this.localLeases(row.id)) continue
      if (!await this.own(row)) continue
      await this.stop(row.id)
      stopped++
    }
    return stopped
  }

  /** Timers, and a last write of the meter; boxes keep running so their daemons reconnect to the next server. */
  dispose(): Promise<void> {
    if (this.disposed) return this.disposed
    for (const timer of [...this.idleTimers.values(), ...this.dozeTimers.values()]) clearTimeout(timer)
    this.dozeTimers.clear()
    this.idleTimers.clear()
    for (const timer of [this.flushTimer, this.renewTimer, this.idleSweep]) if (timer) clearInterval(timer)
    this.flushTimer = undefined
    this.renewTimer = undefined
    this.idleSweep = undefined
    // Runs end with the server: their leases go now rather than when they expire.
    const leases = [...this.held.values()].flatMap(set => [...set])
    this.held.clear()
    this.disposed = (async () => {
      await Promise.all([...this.background])
      if (leases.length) {
        await this.sql.transaction(async tx => {
          const { rows } = await tx.query(`delete from machine_lease where id = any($1::uuid[]) returning machine_id::text as machine_id`, [leases])
          // Boxes nobody else holds are idle from now, not from when their runs started.
          await tx.query(
            `update machine m set idle_since = now(), last_used = now() where id = any($1::uuid[]) and not ${LIVE_LEASE}`,
            [[...new Set(rows.map(row => text(row, 'machine_id')))]],
          )
        }).catch(() => undefined)
      }
      await this.flushMetrics().catch(() => undefined)
    })()
    return this.disposed
  }
}

export const machinePool = {
  name: 'machine-pool',
  inject: ['machines', 'daemons', 'accounts'],
  async apply(ctx: Context, config: MachinePoolConfig): Promise<void> {
    const pgPool = config.sql ? undefined : new pg.Pool({ connectionString: config.url, max: 4 })
    // An idle connection that Postgres closes must not crash the server; the pool reconnects on the next query.
    pgPool?.on('error', error => console.warn(`[machine-pool] lost an idle Postgres connection: ${error.message}`))
    const sql = config.sql ?? (pgPool ? poolClient(pgPool) : undefined)
    if (!sql) throw new TypeError('machine-pool needs a url or a sql client')
    const created = new MachinePool(ctx, config, sql)
    // Disposers run together: the last meter write must finish before the connections close.
    if (pgPool) ctx.fiber.effect(() => async () => { await created.dispose(); await pgPool.end() }, 'machine-pool/pg')
    if (config.bootstrap !== false) await bootstrapMachineTables(sql)
    if (config.egress && (config.network ?? 'egress') === 'egress') {
      created.proxy = await startEgressProxy(config.egress.listen, { root: config.egress.root, policy: token => created.egressPolicy(token) })
      const proxy = created.proxy
      ctx.fiber.effect(() => () => proxy.close(), 'machine-pool/egress')
    }
    await created.restore()
    created.startMetrics(config.metricsFlushMs ?? 60_000)
    created.startTimers()
    const sweep = setInterval(() => { void created.reclaim().catch(() => undefined) }, config.sweepMs ?? 10 * 60_000)
    sweep.unref()
    ctx.fiber.effect(() => async () => { clearInterval(sweep); await created.dispose() }, 'machine-pool/timers')
  },
}

export const name = '@tnega/machine-pool'
