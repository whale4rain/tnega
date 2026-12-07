import type { IncomingMessage } from 'node:http'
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
 * Workbench call), while something on this node says it is still busy
 * ({@link OwnedKeys.keepWhile}: a run, a Project working in the background),
 * and for `idleMs` after all of that ends; then it is let go, so a quiet
 * workspace can move to another node. Whenever this node stops owning a key,
 * let go or lost (its renewal failed, or its local deadline passed),
 * {@link OwnedKeys.onGone} says so, so whatever this node keeps for the
 * workspace (resident agents, their Session writer leases) is dropped before
 * another node needs it.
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
  /** The workspace the key was claimed for, as the request named it. */
  workspace: string | undefined
  open: number
  /** How many of `open` are connections that last (daemon links), which a draining node does not wait for. */
  holds: number
  lastUsed: number
}

/** Why this node no longer owns a key: let go after it went quiet, or lost. */
export interface GoneKey {
  key: string
  workspace: string | undefined
  reason: 'released' | 'lost'
}

type Claimed = { held: true; entry: Held } | { held: false; owner?: string }

/** The keys this node owns because it serves them: `ctx.ownedKeys`. */
export class OwnedKeys extends Service {
  private readonly held = new Map<string, Held>()
  private readonly claiming = new Map<string, Promise<Claimed>>()
  /** Keys being let go: their listeners are tearing the workspace down, then the lease goes. */
  private readonly releasing = new Map<string, Promise<void>>()
  private readonly gone = new Set<(event: GoneKey) => void | Promise<void>>()
  private readonly keepers = new Set<(key: string, workspace: string | undefined) => boolean>()
  private readonly leases: LeaseService
  private draining = false

  constructor(ctx: Context, private readonly idleMs: number) {
    super(ctx, 'ownedKeys')
    this.leases = ctx.get('leases')
  }

  /** Keys held now. */
  keys(): string[] {
    return [...this.held.keys()]
  }

  /**
   * Hear about each key this node stops owning, let go or lost. Returns the
   * unsubscribe. A key let go waits for the listeners before its lease ends.
   */
  onGone(listener: (event: GoneKey) => void | Promise<void>): () => void {
    this.gone.add(listener)
    return () => { this.gone.delete(listener) }
  }

  /** Keep a quiet key while `busy` says its workspace still has work here. Returns the unsubscribe. */
  keepWhile(busy: (key: string, workspace: string | undefined) => boolean): () => void {
    this.keepers.add(busy)
    return () => { this.keepers.delete(busy) }
  }

  private busy(key: string, entry: Held): boolean {
    for (const keeper of this.keepers) {
      try {
        if (keeper(key, entry.workspace)) return true
      } catch {
        return true
      }
    }
    return false
  }

  /** Whether a draining node is done with `key`: nothing works in its workspace and no request is open on it. */
  private finished(key: string, entry: Held): boolean {
    return !this.busy(key, entry) && entry.open - entry.holds <= 0
  }

  /** Claim `key` for a request, or learn who has it. */
  async claim(key: string, workspace?: string): Promise<Claimed> {
    // A key being let go is claimed again only once its workspace is torn down and its lease is gone.
    for (let release = this.releasing.get(key); release; release = this.releasing.get(key)) await release
    const entry = this.held.get(key)
    if (this.draining) {
      // A draining node serves only the work it still has; anything new goes to another node.
      if (entry && this.leases.valid(entry.grant) && !this.finished(key, entry)) {
        entry.workspace ??= workspace
        return { held: true, entry }
      }
      if (entry) await this.letGo(key, entry)
      return { held: false }
    }
    if (entry && this.leases.valid(entry.grant)) {
      // Claimed first without one (a daemon dialled in): what is dropped with the key must be known.
      entry.workspace ??= workspace
      return { held: true, entry }
    }
    if (entry) {
      this.drop(key, 'lost')
      // This claim is over; another one on this node may still hold the lease.
      await this.leases.release(entry.grant).catch(() => undefined)
    }
    let pending = this.claiming.get(key)
    if (!pending) {
      pending = this.leases.claim(key).then((result): Claimed => {
        if (!result.held) return { held: false, owner: result.owner.nodeId }
        const fresh: Held = { grant: result.grant, workspace, open: 0, holds: 0, lastUsed: this.leases.monotonic() }
        this.held.set(key, fresh)
        return { held: true, entry: fresh }
      }).finally(() => { this.claiming.delete(key) })
      this.claiming.set(key, pending)
    }
    const claimed = await pending
    // Shared with a claim that named no workspace (a daemon dialling in): this one names it.
    if (claimed.held) claimed.entry.workspace ??= workspace
    return claimed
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

  /**
   * Mark a connection that lasts on a held key (a watching stream, a
   * daemon's link) open until the returned function runs. A draining node
   * does not wait for it, and `lost` runs if this node stops owning the key
   * first, so the connection can end and reconnect to the new owner.
   */
  lasting(key: string, entry: Held, lost: () => void): () => void {
    const done = this.open(entry)
    entry.holds++
    let released = false
    const off = this.onGone(event => {
      if (event.key !== key) return
      off()
      lost()
    })
    return () => {
      if (released) return
      released = true
      entry.holds--
      off()
      done()
    }
  }

  /**
   * Hold `key` for a connection that lasts (a daemon's link, v2 gateway
   * §2.6): claimed, kept while it is open, and `lost` runs if this node stops
   * owning the key first, so the connection can end and redial its new owner.
   */
  async hold(key: string, lost: () => void, workspace?: string): Promise<{ held: true; release(): void } | { held: false; owner?: string }> {
    const claimed = await this.claim(key, workspace)
    if (!claimed.held) return claimed
    return { held: true, release: this.lasting(key, claimed.entry, lost) }
  }

  private drop(key: string, reason: GoneKey['reason']): void {
    const entry = this.held.get(key)
    if (!entry) return
    this.held.delete(key)
    void this.announce({ key, workspace: entry.workspace, reason })
  }

  private async announce(event: GoneKey): Promise<void> {
    await Promise.all([...this.gone].map(async listener => {
      try {
        await listener(event)
      } catch (error) {
        console.warn(`[tnega] a listener for key ${event.key} failed:`, error)
      }
    }))
  }

  /** Drop what this node keeps for the workspace first, then let the key go; claims wait for both. */
  private async letGo(key: string, entry: Held): Promise<void> {
    if (this.held.get(key) !== entry) {
      await this.releasing.get(key)
      return
    }
    this.held.delete(key)
    const release = (async () => {
      await this.announce({ key, workspace: entry.workspace, reason: 'released' })
      await this.leases.release(entry.grant).catch(() => undefined)
    })().finally(() => { if (this.releasing.get(key) === release) this.releasing.delete(key) })
    this.releasing.set(key, release)
    await release
  }

  /**
   * Stop taking work (v2 gateway design §2.8, deploys): mark this node
   * draining so gateways place nothing new here, refuse keys it does not
   * hold, and let each held key go as soon as its workspace has nothing
   * running and no request open (daemon links do not count: their daemons
   * dial again and land on another node). Call {@link tick} until
   * {@link drained}.
   */
  async drain(): Promise<void> {
    this.draining = true
    await this.leases.setDraining(true).catch(() => undefined)
    await this.tick()
  }

  /** Whether a draining node holds nothing any more. */
  get drained(): boolean {
    return this.draining && this.held.size === 0 && this.releasing.size === 0 && this.claiming.size === 0
  }

  /** Renew what is in use, let go of what has been quiet for `idleMs` (draining: of what is done). */
  async tick(): Promise<void> {
    const now = this.leases.monotonic()
    await Promise.all([...this.held].map(async ([key, entry]) => {
      if (this.draining && this.finished(key, entry)) {
        await this.letGo(key, entry)
        return
      }
      if (this.busy(key, entry)) entry.lastUsed = now
      else if (entry.open === 0 && now - entry.lastUsed >= this.idleMs) {
        await this.letGo(key, entry)
        return
      }
      let renewed: LeaseGrant | undefined
      try {
        renewed = await this.leases.renew(entry.grant)
      } catch {
        // The store did not answer: keep the key until its deadline passes.
        if (!this.leases.valid(entry.grant)) this.drop(key, 'lost')
        return
      }
      if (this.held.get(key) !== entry) return
      if (renewed) entry.grant = renewed
      else this.drop(key, 'lost')
    }))
  }

  /** Let every key go (the node is stopping). */
  async releaseAll(): Promise<void> {
    const entries = [...this.held.values()]
    this.held.clear()
    await Promise.all(entries.map(entry => this.leases.release(entry.grant).catch(() => undefined)))
  }
}

/** A GET that streams events (a Project window, a terminal): it lasts as long as someone watches. */
function watchStream(req: IncomingMessage): boolean {
  const accept = req.headers.accept
  return req.method === 'GET' && typeof accept === 'string' && accept.includes('text/event-stream')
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
      const claimed = await keys.claim(key, url.searchParams.get('workspace') ?? undefined)
      if (!claimed.held) {
        res.writeHead(MISDIRECTED, { 'content-type': 'application/json; charset=utf-8', ...(claimed.owner ? { [OWNER_HEADER]: claimed.owner } : {}) })
        res.end(JSON.stringify({ error: 'another node serves this workspace', ...(claimed.owner ? { owner: claimed.owner } : {}) }))
        return true
      }
      if (watchStream(req)) {
        // A window watching the workspace (a Project's events, a terminal) reconnects anywhere:
        // it never keeps a draining node, and it ends when this node lets the key go.
        res.once('close', keys.lasting(key, claimed.entry, () => res.destroy()))
      } else {
        res.once('close', keys.open(claimed.entry))
      }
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
