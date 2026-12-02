import { resolve } from 'node:path'
import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    leases: LeaseService
  }
}

/**
 * `ctx.leases`: which server process owns a key, shared by every process on
 * one store (docs/plans/v2-gateway-and-box-scheduling.md §2.3).
 *
 * A **key** names a piece of work that must have one owner at a time: a box
 * (`box:<account>/<workspace>/<scope>`), a person's daemon (`device:<id>`), a
 * Project coordinator (`project:<id>`), a long-lived listener (`source:<id>`).
 * The owner is a **node**: one `tnega server` process with an id and an
 * internal address other processes forward to.
 *
 * - **Expiry is judged by the store's clock**, never by a node's wall clock.
 *   A claim or renewal answers with the TTL it granted; the node sets its own
 *   **deadline** on its monotonic clock, measured from when it sent the
 *   request, minus a margin. Past that deadline it must stop acting on the
 *   key ({@link LeaseService.valid}), even if the store would still say it
 *   holds it. Clock skew between nodes and the store then cannot make two
 *   nodes act at once.
 * - **Every new holder gets a higher epoch** (the fencing token). Writes that
 *   matter carry it and are refused with a lower one.
 * - A node that claims a key it already holds keeps its epoch; renewal keeps
 *   it too. A renewal after expiry fails even if nobody took the key: claim
 *   again, and get a new epoch.
 */

export interface LeaseGrant {
  key: string
  /** The fencing token: higher for every new holder of this key. */
  epoch: number
  /** Monotonic milliseconds ({@link LeaseService.monotonic}) after which this node must stop acting on the key. */
  deadline: number
}

export interface NodeInfo {
  id: string
  /** Where other processes reach it: `https://10.0.0.5:8766`. Empty for a node with no internal door. */
  internalUrl: string
  role: NodeRole
  draining: boolean
}

/** `gateway`: routes, holds no lease. `agent`: runs work. `all`: both in one process. */
export type NodeRole = 'gateway' | 'agent' | 'all'

export type ClaimResult =
  | { held: true; grant: LeaseGrant }
  | { held: false; owner: { nodeId: string; epoch: number; node?: NodeInfo } }

export interface ClaimOptions {
  /** How long the store keeps the lease without a renewal. Default {@link LEASE_TTL_MS}. */
  ttlMs?: number
}

/** A lease nobody renewed for this long can be taken over: the numbers the Session lease uses. */
export const LEASE_TTL_MS = 30_000
/** How often {@link LeaseService.hold} renews. */
export const LEASE_RENEW_MS = 5_000
/** How much earlier than the store's expiry a node stops acting. */
export const LEASE_MARGIN_MS = 5_000

export class LeaseLostError extends Error {
  override name = 'LeaseLostError'
  readonly code = 'LEASE_LOST'
}

export interface HoldOptions extends ClaimOptions {
  /** How often to renew a held lease, and to retry a claim someone else holds. Default {@link LEASE_RENEW_MS}. */
  renewMs?: number
}

/**
 * How many claimants on this node share each held lease. A claim that wins
 * a new epoch starts the count at one; a claim of a lease this node already
 * holds adds one; a release takes one off and lets the lease go only at
 * zero. A claimant that lost its lease and claims again starts a new epoch,
 * so a count left behind by a loss never keeps a lease: at worst a release
 * is skipped and the lease expires after its TTL.
 */
export class LocalClaims {
  private readonly counts = new Map<string, { epoch: number; count: number }>()

  /** Note a won claim. */
  claimed(grant: LeaseGrant): void {
    const current = this.counts.get(grant.key)
    if (current && current.epoch === grant.epoch) current.count++
    else this.counts.set(grant.key, { epoch: grant.epoch, count: 1 })
  }

  /** Note a release; true when it was the last claimant's, so the lease goes. */
  letGo(grant: LeaseGrant): boolean {
    const current = this.counts.get(grant.key)
    if (!current || current.epoch !== grant.epoch) return true
    current.count--
    if (current.count > 0) return false
    this.counts.delete(grant.key)
    return true
  }

  private readonly chains = new Map<string, Promise<unknown>>()

  /**
   * Run claims and releases of one key one at a time: a release that counted
   * the last claimant must reach the store before a new claim of the key, or
   * it would expire the lease that claim just kept.
   */
  serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(work)
    this.chains.set(key, run)
    const clear = (): void => { if (this.chains.get(key) === run) this.chains.delete(key) }
    run.then(clear, clear)
    return run
  }

  /** Forget every count (the node left the store). */
  clear(): void {
    this.counts.clear()
  }
}

export abstract class LeaseService extends Service {
  /**
   * Claims of one key from several places on this node (a box's key is
   * claimed by the owner guard for its requests and by the box pool for the
   * box): the store holds one lease, so a Provider counts the claims of each
   * epoch and releases only for the last one ({@link LocalClaims}).
   */
  protected readonly claimants = new LocalClaims()

  constructor(ctx: Context, readonly nodeId: string) {
    super(ctx, 'leases')
  }

  /** Claim `key` for this node, or learn who holds it. */
  abstract claim(key: string, options?: ClaimOptions): Promise<ClaimResult>

  /** Extend a held lease. Undefined: it was lost (expired or taken); stop acting on the key now. */
  abstract renew(grant: LeaseGrant, options?: ClaimOptions): Promise<LeaseGrant | undefined>

  /** Let go of a lease; nothing happens if it is no longer this grant's. */
  abstract release(grant: LeaseGrant): Promise<void>

  /** Who holds `key` now, if anyone. */
  abstract owner(key: string): Promise<{ nodeId: string; epoch: number; node?: NodeInfo } | undefined>

  /** Nodes that sent a heartbeat recently, this one included. */
  abstract nodes(): Promise<NodeInfo[]>

  /** Mark this node draining: it should claim nothing new. */
  abstract setDraining(draining: boolean): Promise<void>

  /** This node's monotonic clock, in milliseconds. Deadlines are on it. */
  abstract monotonic(): number

  /** Whether this node may still act on `grant`: its deadline is ahead. */
  valid(grant: LeaseGrant): boolean {
    return this.monotonic() < grant.deadline
  }

  /** Throw {@link LeaseLostError} unless {@link valid}. Call before an action the lease guards. */
  assertValid(grant: LeaseGrant): void {
    if (!this.valid(grant)) throw new LeaseLostError(`lease ${grant.key} (epoch ${grant.epoch}) is past its deadline`)
  }

  /**
   * Keep `key` while this node lives, for a singleton (a listener that must
   * run once in the cluster). `run` starts when the lease is won and gets a
   * signal that aborts as soon as the lease is lost, its deadline passes, or
   * the hold stops; after a loss the hold tries to win the key again. If `run`
   * returns by itself, the lease is released and, after `renewMs`, claimed
   * again to start `run` once more. The returned function stops the
   * hold, waits for `run` to settle, and releases the lease.
   */
  hold(key: string, run: (signal: AbortSignal, grant: LeaseGrant) => Promise<void>, options: HoldOptions = {}): () => Promise<void> {
    const renewMs = options.renewMs ?? LEASE_RENEW_MS
    const claimOptions: ClaimOptions = options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }
    let stopped = false
    let wake: (() => void) | undefined
    const sleep = (ms: number): Promise<void> => {
      if (stopped) return Promise.resolve()
      return new Promise(resolve => {
        const timer = setTimeout(() => { wake = undefined; resolve() }, ms)
        wake = () => { clearTimeout(timer); wake = undefined; resolve() }
      })
    }
    const loop = async (): Promise<void> => {
      while (!stopped) {
        let result: ClaimResult
        try {
          result = await this.claim(key, claimOptions)
        } catch {
          await sleep(renewMs)
          continue
        }
        if (!result.held) {
          await sleep(renewMs)
          continue
        }
        if (stopped) {
          await this.release(result.grant).catch(() => undefined)
          break
        }
        let grant = result.grant
        const abort = new AbortController()
        // The deadline is kept by a timer, not by the renew loop: a renewal that
        // hangs past it cannot keep `run` going.
        let deadline: NodeJS.Timeout | undefined
        const arm = (): void => {
          if (deadline) clearTimeout(deadline)
          deadline = setTimeout(() => {
            abort.abort(new LeaseLostError(`lease ${key} passed its deadline`))
            wake?.()
          }, Math.max(0, grant.deadline - this.monotonic()))
        }
        arm()
        let ended = false
        const running = run(abort.signal, grant).catch(() => undefined).then(() => {
          ended = true
          wake?.()
        })
        while (!stopped && !ended && !abort.signal.aborted) {
          await sleep(Math.max(0, Math.min(renewMs, grant.deadline - this.monotonic())))
          if (stopped || ended || abort.signal.aborted || !this.valid(grant)) break
          try {
            const renewed = await this.renew(grant, claimOptions)
            if (!renewed) break
            if (abort.signal.aborted) break
            grant = renewed
            arm()
          } catch {
            // The store did not answer: keep going until the deadline passes.
          }
        }
        if (deadline) clearTimeout(deadline)
        if (!abort.signal.aborted) {
          abort.abort(new LeaseLostError(`lease ${key} ${stopped ? 'released' : ended ? 'ended' : 'lost'}`))
        }
        await running
        // Stopped, or `run` returned by itself: let the key go. After a loss, claim again.
        if (stopped || ended) await this.release(grant).catch(() => undefined)
        if (ended && !stopped) await sleep(renewMs)
      }
    }
    const done = loop()
    return async () => {
      stopped = true
      wake?.()
      await done
    }
  }
}

/** Lease keys, so every caller spells them the same way. */
/** A folder path as hosts compare them: resolved, and case-folded on Windows. */
export function canonicalPath(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export const leaseKeys = {
  /** The workspace as the host keeps it (resolved; case-folded on Windows), so `/srv/mia` and `/srv/mia/` are one key. */
  box: (accountId: string, workspace: string, scope = ''): string => `box:${accountId}/${canonicalPath(workspace)}/${scope}`,
  device: (deviceId: string): string => `device:${deviceId}`,
  project: (projectId: string): string => `project:${projectId}`,
  session: (sessionId: string): string => `session:${sessionId}`,
  source: (sourceId: string): string => `source:${sourceId}`,
}

/** `tnega/<host>/<pid>/<random>`: unique per process, readable by every node. */
export function processNodeId(host: string, pid: number, random: string): string {
  return `tnega/${host}/${pid}/${random}`
}

export const name = '@tnega/leases'
