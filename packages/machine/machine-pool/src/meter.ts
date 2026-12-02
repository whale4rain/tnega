import type { DaemonCapabilities, DaemonLink, DaemonMethod, DaemonWorkspace, ParamsOf, RequestOptions, ResultOf } from '@tnega/daemon-protocol'
import type { SqlClient } from './sql.js'
import type { SlotGate } from './slots.js'

/**
 * What a box is doing (v2 gateway and box scheduling §3.6):
 *
 * - `tool`: a daemon call is in flight on a lease;
 * - `wait`: leased, no call in flight (the agent waits for the model or a
 *   person, or a background process runs);
 * - `idle`: running with no lease (the idle clock is counting down);
 * - `paused`, `cold`: as the pool's row says.
 *
 * Only `tool` needs a CPU; `wait` and `idle` are the time a box holds a run
 * place without using it, which is what box scheduling wins back.
 */
export type BoxPhase = 'tool' | 'wait' | 'idle' | 'paused' | 'cold'

export const BOX_PHASES: readonly BoxPhase[] = ['tool', 'wait', 'idle', 'paused', 'cold']

/** `freeze` / `thaw`: a doze between tool calls (§3.5); a thaw's time is what the next call waited. */
export type BoxTransitionKind = 'start' | 'resume' | 'pause' | 'stop' | 'freeze' | 'thaw'

const TRANSITION_KINDS: readonly BoxTransitionKind[] = ['start', 'resume', 'pause', 'stop', 'freeze', 'thaw']

export interface BoxTransition {
  machineId: string
  kind: BoxTransitionKind
  /** How long it took, from asking the Provider to the box being usable (its daemon connected) or gone. */
  ms: number
  at: number
}

export interface BoxPhaseTotals {
  machineId: string
  phase: BoxPhase
  /** Milliseconds spent in each phase since the meter started (or the box was first seen). */
  totals: Record<BoxPhase, number>
}

export interface TransitionSummary {
  kind: BoxTransitionKind
  count: number
  p50: number
  p95: number
  max: number
}

export interface SlotWaitSummary {
  /** Calls that took a slot (§3.2). */
  count: number
  /** Of those, how many had to wait for one. */
  waited: number
  p95: number
  max: number
}

export interface BoxMetrics {
  boxes: BoxPhaseTotals[]
  transitions: TransitionSummary[]
  slotWait: SlotWaitSummary
  /** Share of running time (tool + wait + idle) spent in `tool`, over every box: the duty cycle. */
  dutyCycle: number | undefined
}

interface Track {
  state: 'running' | 'paused' | 'cold'
  leases: number
  inflight: number
  phase: BoxPhase
  since: number
  totals: Record<BoxPhase, number>
  /** Totals already written to the database. */
  flushed: Record<BoxPhase, number>
  /** Stopped and its row removed. */
  gone: boolean
}

function zero(): Record<BoxPhase, number> {
  return { tool: 0, wait: 0, idle: 0, paused: 0, cold: 0 }
}

function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0
}

/** Keep this many recent transitions in memory for {@link BoxMeter.metrics}. */
const RECENT_TRANSITIONS = 1_000

/**
 * Time per phase and transition latencies of the pool's boxes. It changes no
 * behaviour: the pool tells it what happens, and it adds up.
 */
export class BoxMeter {
  private readonly boxes = new Map<string, Track>()
  private recent: BoxTransition[] = []
  private pending: BoxTransition[] = []
  private slotWaits: Array<{ ms: number; waited: boolean }> = []
  /** Flushes run one at a time, so two never write the same time twice. */
  private flushing: Promise<void> = Promise.resolve()

  constructor(private readonly now: () => number = Date.now) {}

  private track(id: string): Track {
    let track = this.boxes.get(id)
    if (!track) {
      track = { state: 'cold', leases: 0, inflight: 0, phase: 'cold', since: this.now(), totals: zero(), flushed: zero(), gone: false }
      this.boxes.set(id, track)
    }
    return track
  }

  private settle(track: Track): void {
    const now = this.now()
    track.totals[track.phase] += Math.max(0, now - track.since)
    track.since = now
    track.phase = track.state !== 'running' ? track.state
      : track.inflight > 0 ? 'tool'
        : track.leases > 0 ? 'wait'
          : 'idle'
  }

  state(id: string, state: Track['state']): void {
    const track = this.track(id)
    track.state = state
    track.gone = false
    this.settle(track)
  }

  leases(id: string, count: number): void {
    const track = this.track(id)
    track.leases = count
    this.settle(track)
  }

  callStarted(id: string): void {
    const track = this.track(id)
    track.inflight += 1
    this.settle(track)
  }

  callEnded(id: string): void {
    const track = this.track(id)
    track.inflight = Math.max(0, track.inflight - 1)
    this.settle(track)
  }

  transition(machineId: string, kind: BoxTransitionKind, ms: number): void {
    const entry = { machineId, kind, ms: Math.max(0, Math.round(ms)), at: this.now() }
    this.recent.push(entry)
    if (this.recent.length > RECENT_TRANSITIONS) this.recent = this.recent.slice(-RECENT_TRANSITIONS)
    this.pending.push(entry)
  }

  /** How long a call waited for an active slot. */
  slotWaited(ms: number, waited: boolean): void {
    this.slotWaits.push({ ms: Math.max(0, Math.round(ms)), waited })
    if (this.slotWaits.length > RECENT_TRANSITIONS) this.slotWaits = this.slotWaits.slice(-RECENT_TRANSITIONS)
  }

  /** A box the pool no longer has (stopped and its row removed). */
  forget(id: string): void {
    const track = this.boxes.get(id)
    if (!track) return
    track.state = 'cold'
    track.leases = 0
    track.inflight = 0
    track.gone = true
    this.settle(track)
  }

  /** Daemon calls in flight on the box. */
  inflight(id: string): number {
    return this.boxes.get(id)?.inflight ?? 0
  }

  phase(id: string): BoxPhase | undefined {
    return this.boxes.get(id)?.phase
  }

  metrics(): BoxMetrics {
    const boxes: BoxPhaseTotals[] = []
    let running = 0
    let tool = 0
    for (const [machineId, track] of this.boxes) {
      this.settle(track)
      boxes.push({ machineId, phase: track.phase, totals: { ...track.totals } })
      running += track.totals.tool + track.totals.wait + track.totals.idle
      tool += track.totals.tool
    }
    const transitions: TransitionSummary[] = []
    for (const kind of TRANSITION_KINDS) {
      const times = this.recent.filter(entry => entry.kind === kind).map(entry => entry.ms).sort((a, b) => a - b)
      if (!times.length) continue
      transitions.push({ kind, count: times.length, p50: percentile(times, 0.5), p95: percentile(times, 0.95), max: times.at(-1) ?? 0 })
    }
    const waits = this.slotWaits.map(entry => entry.ms).sort((a, b) => a - b)
    const slotWait = { count: waits.length, waited: this.slotWaits.filter(entry => entry.waited).length, p95: percentile(waits, 0.95), max: waits.at(-1) ?? 0 }
    return { boxes, transitions, slotWait, dutyCycle: running > 0 ? tool / running : undefined }
  }

  /** Write what changed since the last flush: phase time per box and minute, and the transitions. */
  async flush(sql: SqlClient): Promise<void> {
    const run = this.flushing.catch(() => undefined).then(() => this.flushOnce(sql))
    this.flushing = run
    await run
  }

  private async flushOnce(sql: SqlClient): Promise<void> {
    const minute = new Date(Math.floor(this.now() / 60_000) * 60_000).toISOString()
    const transitions = this.pending
    this.pending = []
    const rows: Array<{ id: string; delta: Record<BoxPhase, number>; track: Track }> = []
    for (const [id, track] of this.boxes) {
      this.settle(track)
      const delta = zero()
      let any = false
      for (const phase of BOX_PHASES) {
        delta[phase] = track.totals[phase] - track.flushed[phase]
        // `cold` has no column: time spent cold alone writes no row.
        if (delta[phase] > 0 && phase !== 'cold') any = true
      }
      if (!any) track.flushed.cold = track.totals.cold
      if (any) rows.push({ id, delta, track })
    }
    try {
      await sql.transaction(async tx => {
        for (const { id, delta } of rows) {
          await tx.query(
            `insert into box_phase (machine_id, minute, tool_ms, wait_ms, idle_ms, paused_ms) values ($1::uuid, $2::timestamptz, $3, $4, $5, $6)
             on conflict (machine_id, minute) do update set
               tool_ms = box_phase.tool_ms + excluded.tool_ms, wait_ms = box_phase.wait_ms + excluded.wait_ms,
               idle_ms = box_phase.idle_ms + excluded.idle_ms, paused_ms = box_phase.paused_ms + excluded.paused_ms`,
            [id, minute, Math.round(delta.tool), Math.round(delta.wait), Math.round(delta.idle), Math.round(delta.paused)],
          )
        }
        for (const entry of transitions) {
          await tx.query(
            `insert into box_transition (machine_id, kind, ms, at) values ($1::uuid, $2, $3, $4::timestamptz)`,
            [entry.machineId, entry.kind, entry.ms, new Date(entry.at).toISOString()],
          )
        }
        // Raw rows are kept a week; that is enough to tune by.
        await tx.query(`delete from box_transition where at < now() - interval '7 days'`)
        await tx.query(`delete from box_phase where minute < now() - interval '30 days'`)
      })
    } catch (error) {
      this.pending = [...transitions, ...this.pending]
      throw error
    }
    for (const { delta, track } of rows) {
      for (const phase of BOX_PHASES) track.flushed[phase] += delta[phase]
    }
    // A box the pool stopped for good is dropped once its last numbers are written.
    for (const [id, track] of this.boxes) {
      if (track.gone && BOX_PHASES.every(phase => phase === 'cold' || track.totals[phase] === track.flushed[phase])) this.boxes.delete(id)
    }
  }
}

export const METER_TABLES = [
  `create table if not exists box_phase (
    machine_id uuid not null, minute timestamptz not null,
    tool_ms bigint not null default 0, wait_ms bigint not null default 0,
    idle_ms bigint not null default 0, paused_ms bigint not null default 0,
    primary key (machine_id, minute)
  )`,
  `create table if not exists box_transition (
    id bigserial primary key, machine_id uuid not null,
    kind text not null,
    ms int not null, at timestamptz not null
  )`,
  // Doze added `freeze` and `thaw`; the first tables listed only four kinds.
  `alter table box_transition drop constraint if exists box_transition_kind_check`,
  `create index if not exists box_transition_at on box_transition (at)`,
]

/**
 * Calls that wait for an active slot: the ones that make the box work.
 * Opening or resuming a stream, starting a background process and killing
 * one return at once (a background process is a hold, §3.5, not a call).
 */
function field(value: unknown, key: string): string {
  const found = value && typeof value === 'object' ? Reflect.get(value, key) : undefined
  return typeof found === 'string' ? found : ''
}

const SLOT_METHODS: ReadonlySet<DaemonMethod> = new Set<DaemonMethod>([
  'fs/realRoot', 'fs/resolve', 'fs/stat', 'fs/read', 'fs/write', 'fs/list', 'fs/mkdir', 'fs/remove', 'fs/rename',
  'process/shell', 'process/run', 'http/fetch', 'service/call',
])

export interface MeteredLinkHooks {
  /**
   * Before anything else in a call: a dozing box is thawed first (the call
   * waits for the returned promise).
   */
  beforeCall?(): Promise<void> | undefined
  /** Holds opened or closed (background processes, open streams): a box with one is never frozen. */
  onHolds?(count: number): void
  onStart(): void
  onEnd(): void
  /** The host's active slots; calls that work wait for one. */
  slots?: SlotGate
  onSlotWait?(ms: number, waited: boolean): void
}

/**
 * A box's daemon link that tells the meter when calls start and end, and
 * makes working calls take an active slot. One per underlying link, so
 * whoever compares links by identity still can.
 */
export class MeteredLink implements DaemonLink {
  /** Calls begun and not yet ended, counted from before they wait for a thaw or a slot. */
  private pending = 0
  /**
   * Handles of processes that exited, the last few: a fast-failing process can
   * report its exit before its start returns, and must not leave a hold behind.
   */
  private readonly exited: string[] = []

  /**
   * @param holds Background processes and streams open in the box: what keeps
   *   it hot between calls. The pool passes one set per box, so holds outlive
   *   a reconnect of its daemon.
   */
  constructor(private readonly inner: DaemonLink, private readonly hooks: MeteredLinkHooks, private readonly holds: Set<string> = new Set()) {
    inner.onNotification('process/exit', params => {
      const handle = field(params, 'handle')
      if (!handle) return
      this.exited.push(handle)
      if (this.exited.length > 64) this.exited.shift()
      this.drop(`process:${handle}`)
    })
    inner.onNotification('stream/end', params => this.drop(`stream:${field(params, 'stream')}`))
  }

  get holdCount(): number {
    return this.holds.size
  }

  /** Calls in progress on this link, including those still waiting for a thaw or a slot. */
  get pendingCount(): number {
    return this.pending
  }

  private hold(key: string, id: string): void {
    // A missing id would make every such hold one key, and one drop would end them all.
    if (!id || this.holds.has(key)) return
    this.holds.add(key)
    this.hooks.onHolds?.(this.holds.size)
  }

  private drop(key: string): void {
    if (this.holds.delete(key)) this.hooks.onHolds?.(this.holds.size)
  }

  doze(): void {
    this.inner.doze?.()
  }

  wake(): void {
    this.inner.wake?.()
  }

  get deviceId(): string { return this.inner.deviceId }
  get protocolVersion(): number { return this.inner.protocolVersion }
  get capabilities(): DaemonCapabilities { return this.inner.capabilities }
  get workspaces(): readonly DaemonWorkspace[] { return this.inner.workspaces }
  get closed(): boolean { return this.inner.closed }

  async call<M extends DaemonMethod>(method: M, params: ParamsOf<M>, options?: RequestOptions): Promise<ResultOf<M>> {
    // Counted from here, so the box cannot doze while this call waits for a thaw or a slot.
    this.pending++
    let counted = true
    const settle = (): void => {
      if (!counted) return
      counted = false
      this.pending--
    }
    try {
      await this.hooks.beforeCall?.()
      const slots = SLOT_METHODS.has(method) ? this.hooks.slots : undefined
      let giveBack: (() => void) | undefined
      if (slots) {
        const began = performance.now()
        const slot = await slots.take(options?.signal)
        giveBack = slot.release
        this.hooks.onSlotWait?.(performance.now() - began, slot.waited)
      }
      this.hooks.onStart()
      try {
        const result = await this.inner.call(method, params, options)
        if (method === 'process/start') {
          const handle = field(result, 'handle')
          if (!this.exited.includes(handle)) this.hold(`process:${handle}`, handle)
        }
        if (method === 'stream/open' || method === 'stream/resume') this.hold(`stream:${field(params, 'stream')}`, field(params, 'stream'))
        if (method === 'stream/close') this.drop(`stream:${field(params, 'stream')}`)
        return result
      } finally {
        // No longer pending when the end is announced: the box may doze from here.
        settle()
        this.hooks.onEnd()
        giveBack?.()
      }
    } finally {
      settle()
    }
  }

  onNotification(method: string, listener: (params: unknown) => void): () => void {
    return this.inner.onNotification(method, listener)
  }

  onClose(listener: (reason?: string) => void): () => void {
    return this.inner.onClose(listener)
  }

  close(reason?: string): void {
    this.inner.close(reason)
  }
}
