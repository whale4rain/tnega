import { afterEach } from 'vitest'
import { Context } from '@tnega/core'
import type { LeaseService } from '@tnega/leases'
import { leaseContract } from '../../leases/test/contract.js'
import { MemoryLeaseBoard, MemoryLeaseService, leasesMemory } from '../src/index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

leaseContract(() => {
  let storeNow = Date.UTC(2026, 10, 30, 12, 0)
  const board = new MemoryLeaseBoard(() => storeNow)
  const clocks = new Map<string, { at: number }>()
  return {
    ttlMs: 1_000,
    async nodes(count) {
      const services: LeaseService[] = []
      for (let i = 0; i < count; i += 1) {
        const clock = { at: 0 }
        const ctx = new Context()
        const mounted = await ctx.plugin(leasesMemory, { board, nodeId: `node-${i}`, monotonic: () => clock.at })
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
      storeNow += 2_000
    },
    async leave(service) {
      if (service instanceof MemoryLeaseService) service.leave()
    },
  }
})
