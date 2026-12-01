import { Service, type Context } from '@tnega/core'
import { MISDIRECTED, OWNER_HEADER, ownerKey } from '@tnega/gateway-routing'
import { LEASE_RENEW_MS, type LeaseGrant, type LeaseService } from '@tnega/leases'

declare module '@tnega/core' {
  interface ServiceMap {
    ownedKeys: OwnedKeys
  }
}

/**
 * `@tnega/owner-guard`: an agent node serves a workspace only while it owns
 * the key (v2 gateway design §2.4, step 3 and 4). Every request about a
 * workspace passes this guard after sign-in: the node claims the key, or
 * answers `421 Misdirected` naming the node that holds it, and the gateway
 * asks that one instead. Two gateways placing one key on two nodes is then
 * harmless: only one claim wins.
 *
 * A key is kept (renewed) while requests on it are open (a run's stream, a
 * Workbench call) and for `idleMs` after the last one ends, then let go, so
 * a quiet workspace can move to another node. A key this node loses (its
 * renewal failed, or its local deadline passed) is announced on
 * {@link OwnedKeys.onLost}, so whatever this node keeps for it can be dropped.
 */

export interface OwnerGuardConfig {
  /** How long a key stays held after its last request ends. Default 5 minutes. */
  idleMs?: number
  /** How often held keys are renewed. Default {@link LEASE_RENEW_MS}. */
  renewMs?: number
}

export const DEFAULT_OWNER_IDLE_MS = 5 * 60_000

interface Held {
  grant: LeaseGrant
  open: number
  lastUsed: number
}

type Claimed = { held: true; entry: Held } | { held: false; owner?: string }

/** The keys this node owns because it serves them: `ctx.ownedKeys`. */
export class OwnedKeys extends Service {
  private readonly held = new Map<string, Held>()
  private readonly claiming = new Map<string, Promise<Claimed>>()
  private readonly lost = new Set<(key: string) => void>()
  private readonly leases: LeaseService

  constructor(ctx: Context, private readonly idleMs: number) {
    super(ctx, 'ownedKeys')
    this.leases = ctx.get('leases')
  }

  /** Keys held now. */
  keys(): string[] {
    return [...this.held.keys()]
  }

  /** Hear about each key this node lost while holding it. Returns the unsubscribe. */
  onLost(listener: (key: string) => void): () => void {
    this.lost.add(listener)
    return () => { this.lost.delete(listener) }
  }

  /** Claim `key` for a request, or learn who has it. */
  async claim(key: string): Promise<Claimed> {
    const entry = this.held.get(key)
    if (entry && this.leases.valid(entry.grant)) return { held: true, entry }
    if (entry) this.drop(key)
    let pending = this.claiming.get(key)
    if (!pending) {
      pending = this.leases.claim(key).then((result): Claimed => {
        if (!result.held) return { held: false, owner: result.owner.nodeId }
        const fresh: Held = { grant: result.grant, open: 0, lastUsed: this.leases.monotonic() }
        this.held.set(key, fresh)
        return { held: true, entry: fresh }
      }).finally(() => { this.claiming.delete(key) })
      this.claiming.set(key, pending)
    }
    return pending
  }

  /** Mark a request on a held key open until `done` runs. */
  open(entry: Held): () => void {
    entry.open++
    let closed = false
    return () => {
      if (closed) return
      closed = true
      entry.open--
      entry.lastUsed = this.leases.monotonic()
    }
  }

  private drop(key: string): void {
    if (!this.held.delete(key)) return
    for (const listener of [...this.lost]) {
      try {
        listener(key)
      } catch (error) {
        console.warn(`[tnega] a listener for lost key ${key} failed:`, error)
      }
    }
  }

  /** Renew what is in use, let go of what has been quiet for `idleMs`. */
  async tick(): Promise<void> {
    const now = this.leases.monotonic()
    await Promise.all([...this.held].map(async ([key, entry]) => {
      if (entry.open === 0 && now - entry.lastUsed >= this.idleMs) {
        this.held.delete(key)
        await this.leases.release(entry.grant).catch(() => undefined)
        return
      }
      let renewed: LeaseGrant | undefined
      try {
        renewed = await this.leases.renew(entry.grant)
      } catch {
        // The store did not answer: keep the key until its deadline passes.
        if (!this.leases.valid(entry.grant)) this.drop(key)
        return
      }
      if (this.held.get(key) !== entry) return
      if (renewed) entry.grant = renewed
      else this.drop(key)
    }))
  }

  /** Let every key go (the node is stopping). */
  async releaseAll(): Promise<void> {
    const entries = [...this.held.values()]
    this.held.clear()
    await Promise.all(entries.map(entry => this.leases.release(entry.grant).catch(() => undefined)))
  }
}

/** Mount on an agent node, after sign-in: `await ctx.plugin(ownerGuard, {})`. */
export const ownerGuard = {
  name: 'owner-guard',
  inject: ['leases', 'webServer'],
  apply(ctx: Context, config: OwnerGuardConfig = {}): void {
    const keys = new OwnedKeys(ctx, config.idleMs ?? DEFAULT_OWNER_IDLE_MS)
    const web = ctx.get('webServer')
    ctx.fiber.effect(() => web.registerGuard(async (req, res, url) => {
      const key = ownerKey(url, web.attributes(req).principal?.accountId)
      if (!key) return false
      const claimed = await keys.claim(key)
      if (!claimed.held) {
        res.writeHead(MISDIRECTED, { 'content-type': 'application/json; charset=utf-8', ...(claimed.owner ? { [OWNER_HEADER]: claimed.owner } : {}) })
        res.end(JSON.stringify({ error: 'another node serves this workspace', ...(claimed.owner ? { owner: claimed.owner } : {}) }))
        return true
      }
      res.once('close', keys.open(claimed.entry))
      return false
    }), 'owner-guard/guard')
    const renewMs = config.renewMs ?? LEASE_RENEW_MS
    ctx.fiber.effect(() => {
      let running = false
      const timer = setInterval(() => {
        if (running) return
        running = true
        void keys.tick().finally(() => { running = false })
      }, renewMs)
      timer.unref()
      return async () => {
        clearInterval(timer)
        await keys.releaseAll()
      }
    }, 'owner-guard/renew')
  },
}

export const name = '@tnega/owner-guard'
