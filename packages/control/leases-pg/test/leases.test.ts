import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import type { LeaseService } from '@tnega/leases'
import { leaseContract } from '../../leases/test/contract.js'
import { PgLeaseService, leasesPg, type SqlClient } from '../src/index.js'

let db: PGlite
const cleanups: Array<() => Promise<void>> = []

beforeAll(async () => {
  db = new PGlite()
  await db.waitReady
})
afterAll(async () => {
  await db.close()
})
beforeEach(async () => {
  await db.exec('drop table if exists lease; drop table if exists lease_node')
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sql: SqlClient = {
  query: (text, params) => db.query(text, params),
  transaction: work => db.transaction(tx => work({ query: (text, params) => tx.query(text, params) })),
}

const TTL_MS = 120

leaseContract(() => {
  const clocks = new Map<string, { at: number }>()
  return {
    ttlMs: TTL_MS,
    async nodes(count) {
      const services: LeaseService[] = []
      for (let i = 0; i < count; i += 1) {
        const clock = { at: 0 }
        const ctx = new Context()
        const mounted = await ctx.plugin(leasesPg, { sql, nodeId: `node-${i}`, heartbeatMs: 0, monotonic: () => clock.at, role: 'agent' })
        cleanups.push(() => mounted.dispose())
        const service = ctx.get('leases')
        clocks.set(service.nodeId, clock)
        services.push(service)
      }
      return services
    },
    advance(service, ms) {
      const clock = clocks.get(service.nodeId)
      if (clock) clock.at += ms
    },
    async expire() {
      // Postgres judges expiry by its own clock: wait past the TTL.
      await new Promise(resolve => setTimeout(resolve, TTL_MS + 30))
    },
    async leave(service) {
      if (service instanceof PgLeaseService) await service.leave()
    },
  }
})

it('records the node with its role and internal address, and the node leaves with the plugin', async () => {
  const ctx = new Context()
  const mounted = await ctx.plugin(leasesPg, { sql, nodeId: 'gw-1', role: 'gateway', internalUrl: 'https://10.0.0.5:8766', heartbeatMs: 0 })
  const leases = ctx.get('leases')
  expect(await leases.nodes()).toEqual([{ id: 'gw-1', internalUrl: 'https://10.0.0.5:8766', role: 'gateway', draining: false }])
  await mounted.dispose()
  const { rows } = await db.query('select id from lease_node')
  expect(rows).toEqual([])
})

it('keeps a key\'s epoch growing after its holder\'s node row is gone', async () => {
  const ctx = new Context()
  const mounted = await ctx.plugin(leasesPg, { sql, nodeId: 'old', heartbeatMs: 0 })
  const first = await ctx.get('leases').claim('k', { ttlMs: 60_000 })
  await mounted.dispose()
  const next = new Context()
  const again = await next.plugin(leasesPg, { sql, nodeId: 'new', heartbeatMs: 0 })
  cleanups.push(() => again.dispose())
  const second = await next.get('leases').claim('k', { ttlMs: 60_000 })
  expect(first.held && second.held && second.grant.epoch > first.grant.epoch).toBe(true)
})

it('comes back draining when its node row was swept while it was cut off', async () => {
  const ctx = new Context()
  const mounted = await ctx.plugin(leasesPg, { sql, nodeId: 'drain-1', heartbeatMs: 0 })
  cleanups.push(() => mounted.dispose())
  const leases = ctx.get('leases')
  if (!(leases instanceof PgLeaseService)) throw new Error('pg leases')
  await leases.setDraining(true)
  await db.query(`delete from lease_node where id = 'drain-1'`)
  await leases.heartbeat()
  expect((await leases.nodes()).find(node => node.id === 'drain-1')?.draining).toBe(true)
})

it('reads owners and nodes in a read-only view, which never joins as a node or claims', async () => {
  const agent = new Context()
  const mountedAgent = await agent.plugin(leasesPg, { sql, nodeId: 'agent-1', role: 'agent', internalUrl: 'https://10.0.0.6:8766', heartbeatMs: 0 })
  cleanups.push(() => mountedAgent.dispose())
  await agent.get('leases').claim('k', { ttlMs: 60_000 })
  const gateway = new Context()
  const mounted = await gateway.plugin(leasesPg, { sql, nodeId: 'gw-1', role: 'gateway', readOnly: true })
  const view = gateway.get('leases')
  expect((await view.owner('k'))?.node?.id).toBe('agent-1')
  expect((await view.nodes()).map(node => node.id)).toEqual(['agent-1'])
  await expect(view.claim('other')).rejects.toThrow(/read-only/u)
  await mounted.dispose()
  // Leaving wrote nothing: the agent still holds its key.
  expect((await agent.get('leases').owner('k'))?.nodeId).toBe('agent-1')
})
