import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import type { Context } from '@tnega/core'
import {
  LEASE_MARGIN_MS,
  LEASE_TTL_MS,
  LeaseService,
  processNodeId,
  type ClaimOptions,
  type ClaimResult,
  type LeaseGrant,
  type NodeInfo,
  type NodeRole,
} from '@tnega/leases'

interface Entry {
  nodeId: string
  epoch: number
  until: number
}

/**
 * The shared state of in-memory leases: one per process for local mode
 * (`--role all` with no Postgres), or one shared by several services in a
 * test so they behave like nodes on one store. `now` is the store's clock.
 */
export class MemoryLeaseBoard {
  readonly leases = new Map<string, Entry>()
  readonly nodes = new Map<string, NodeInfo & { seen: number }>()

  constructor(readonly now: () => number = Date.now) {}

  live(key: string): Entry | undefined {
    const entry = this.leases.get(key)
    return entry && entry.until >= this.now() ? entry : undefined
  }
}

export interface LeasesMemoryConfig {
  board?: MemoryLeaseBoard
  nodeId?: string
  internalUrl?: string
  role?: NodeRole
  /** This node's monotonic clock; tests move it. Default `performance.now`. */
  monotonic?: () => number
  /** Subtracted from each granted TTL for the local deadline. Default {@link LEASE_MARGIN_MS}, capped at half the TTL. */
  marginMs?: number
}

export class MemoryLeaseService extends LeaseService {
  private readonly board: MemoryLeaseBoard
  private readonly clock: () => number
  private readonly marginMs: number | undefined

  constructor(ctx: Context, config: LeasesMemoryConfig) {
    super(ctx, config.nodeId ?? processNodeId(hostname(), process.pid, randomBytes(4).toString('hex')))
    this.board = config.board ?? new MemoryLeaseBoard()
    this.clock = config.monotonic ?? (() => performance.now())
    this.marginMs = config.marginMs
    this.board.nodes.set(this.nodeId, {
      id: this.nodeId,
      internalUrl: config.internalUrl ?? '',
      role: config.role ?? 'all',
      draining: false,
      seen: this.board.now(),
    })
  }

  monotonic(): number {
    return this.clock()
  }

  private grant(key: string, epoch: number, sentAt: number, ttlMs: number): LeaseGrant {
    const margin = Math.min(this.marginMs ?? LEASE_MARGIN_MS, ttlMs / 2)
    return { key, epoch, deadline: sentAt + ttlMs - margin }
  }

  private nodeInfo(id: string): NodeInfo | undefined {
    const node = this.board.nodes.get(id)
    if (!node) return undefined
    return { id: node.id, internalUrl: node.internalUrl, role: node.role, draining: node.draining }
  }

  async claim(key: string, options: ClaimOptions = {}): Promise<ClaimResult> {
    const sentAt = this.monotonic()
    const ttlMs = options.ttlMs ?? LEASE_TTL_MS
    const now = this.board.now()
    const current = this.board.leases.get(key)
    if (current && current.until >= now && current.nodeId !== this.nodeId) {
      const node = this.nodeInfo(current.nodeId)
      return { held: false, owner: { nodeId: current.nodeId, epoch: current.epoch, ...(node ? { node } : {}) } }
    }
    const keep = current && current.nodeId === this.nodeId && current.until >= now
    const epoch = keep ? current.epoch : (current?.epoch ?? 0) + 1
    this.board.leases.set(key, { nodeId: this.nodeId, epoch, until: now + ttlMs })
    const grant = this.grant(key, epoch, sentAt, ttlMs)
    this.claimants.claimed(grant)
    return { held: true, grant }
  }

  async renew(grant: LeaseGrant, options: ClaimOptions = {}): Promise<LeaseGrant | undefined> {
    const sentAt = this.monotonic()
    const ttlMs = options.ttlMs ?? LEASE_TTL_MS
    const live = this.board.live(grant.key)
    if (!live || live.nodeId !== this.nodeId || live.epoch !== grant.epoch) return undefined
    live.until = this.board.now() + ttlMs
    return this.grant(grant.key, grant.epoch, sentAt, ttlMs)
  }

  async release(grant: LeaseGrant): Promise<void> {
    // Someone else on this node still uses the lease.
    if (!this.claimants.letGo(grant)) return
    const current = this.board.leases.get(grant.key)
    if (current && current.nodeId === this.nodeId && current.epoch === grant.epoch) {
      // Keep the epoch so the next holder's is higher.
      current.until = -Infinity
    }
  }

  async owner(key: string): Promise<{ nodeId: string; epoch: number; node?: NodeInfo } | undefined> {
    const live = this.board.live(key)
    if (!live) return undefined
    const node = this.nodeInfo(live.nodeId)
    return { nodeId: live.nodeId, epoch: live.epoch, ...(node ? { node } : {}) }
  }

  async nodes(): Promise<NodeInfo[]> {
    return [...this.board.nodes.keys()].flatMap(id => this.nodeInfo(id) ?? [])
  }

  async setDraining(draining: boolean): Promise<void> {
    const node = this.board.nodes.get(this.nodeId)
    if (node) node.draining = draining
  }

  /** Leave the board: this node's leases expire at once. */
  leave(): void {
    this.board.nodes.delete(this.nodeId)
    this.claimants.clear()
    for (const entry of this.board.leases.values()) if (entry.nodeId === this.nodeId) entry.until = -Infinity
  }
}

/** Plugin: provide `ctx.leases` in memory. Leases of this node are dropped with the plugin. */
export const leasesMemory = {
  name: 'leases-memory',
  apply(ctx: Context, config: LeasesMemoryConfig = {}): void {
    const service = new MemoryLeaseService(ctx, config)
    ctx.fiber.effect(() => () => service.leave(), 'leases-memory/leave')
  },
}

export const name = '@tnega/leases-memory'
