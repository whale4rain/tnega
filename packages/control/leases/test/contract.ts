import { expect, it } from 'vitest'
import { LeaseLostError, type LeaseGrant, type LeaseService } from '../src/index.js'

/**
 * What every `ctx.leases` Provider must do. `nodes(n)` mounts `n` services
 * on one shared store, each with its own monotonic clock that `advance`
 * moves; `expire` makes every lease granted so far outlive its TTL on the
 * store's clock (by waiting or by moving that clock).
 */
export interface LeaseHarness {
  nodes(count: number): Promise<LeaseService[]>
  advance(service: LeaseService, ms: number): void
  expire(): Promise<void>
  /** TTL to claim with, short when `expire` really waits. */
  ttlMs: number
  /** Stop a node the way a crash would not: it leaves cleanly. */
  leave(service: LeaseService): Promise<void>
}

function held(result: Awaited<ReturnType<LeaseService['claim']>>): LeaseGrant {
  if (!result.held) throw new Error(`expected to hold, owner is ${result.owner.nodeId}`)
  return result.grant
}

export function leaseContract(harness: () => LeaseHarness): void {
  it('gives a key to exactly one of two nodes claiming at once, and tells the other who holds it', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    const results = await Promise.all([a.claim('box:k', { ttlMs: h.ttlMs }), b.claim('box:k', { ttlMs: h.ttlMs })])
    const winners = results.filter(result => result.held)
    expect(winners).toHaveLength(1)
    const loser = results.find(result => !result.held)
    const winner = results[0]?.held ? a : b
    expect(loser && !loser.held ? loser.owner.nodeId : undefined).toBe(winner.nodeId)
    expect((await a.owner('box:k'))?.nodeId).toBe(winner.nodeId)
  })

  it('keeps the epoch when the holder claims or renews again, and raises it for every new holder', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    const first = held(await a.claim('k', { ttlMs: h.ttlMs }))
    const again = held(await a.claim('k', { ttlMs: h.ttlMs }))
    expect(again.epoch).toBe(first.epoch)
    const renewed = await a.renew(again, { ttlMs: h.ttlMs })
    expect(renewed?.epoch).toBe(first.epoch)
    expect((await b.claim('k', { ttlMs: h.ttlMs })).held).toBe(false)
    await h.expire()
    const taken = held(await b.claim('k', { ttlMs: h.ttlMs }))
    expect(taken.epoch).toBeGreaterThan(first.epoch)
    // The old holder's renewal fails: it lost the key.
    expect(await a.renew(first, { ttlMs: h.ttlMs })).toBeUndefined()
    await b.release(taken)
    const back = held(await a.claim('k', { ttlMs: h.ttlMs }))
    expect(back.epoch).toBeGreaterThan(taken.epoch)
  })

  it('keeps a key two claimants on one node share until both let go', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    const guard = held(await a.claim('box:shared', { ttlMs: h.ttlMs }))
    const pool = held(await a.claim('box:shared', { ttlMs: h.ttlMs }))
    await a.release(guard)
    expect((await b.claim('box:shared', { ttlMs: h.ttlMs })).held).toBe(false)
    expect(await a.renew(pool, { ttlMs: h.ttlMs })).toBeDefined()
    await a.release(pool)
    expect((await b.claim('box:shared', { ttlMs: h.ttlMs })).held).toBe(true)
  })

  it('fails a renewal after expiry even when nobody took the key', async () => {
    const h = harness()
    const [a] = await h.nodes(1)
    if (!a) throw new Error('one node')
    const grant = held(await a.claim('k', { ttlMs: h.ttlMs }))
    await h.expire()
    expect(await a.renew(grant, { ttlMs: h.ttlMs })).toBeUndefined()
    expect(await a.owner('k')).toBeUndefined()
  })

  it('stops a node at its own deadline whatever its wall clock says', async () => {
    const h = harness()
    const [a] = await h.nodes(1)
    if (!a) throw new Error('one node')
    const grant = held(await a.claim('k', { ttlMs: h.ttlMs }))
    expect(a.valid(grant)).toBe(true)
    // The store still says a holds the key, but a's own clock has passed the deadline.
    h.advance(a, h.ttlMs)
    expect((await a.owner('k'))?.nodeId).toBe(a.nodeId)
    expect(a.valid(grant)).toBe(false)
    expect(() => a.assertValid(grant)).toThrow(LeaseLostError)
  })

  it('frees a leaving node\'s keys at once', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    const grant = held(await a.claim('k', { ttlMs: 60_000 }))
    await h.leave(a)
    const taken = held(await b.claim('k', { ttlMs: h.ttlMs }))
    expect(taken.epoch).toBeGreaterThan(grant.epoch)
  })

  it('lists live nodes and their draining flag', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    await b.setDraining(true)
    const nodes = await a.nodes()
    expect(nodes.map(node => node.id).sort()).toEqual([a.nodeId, b.nodeId].sort())
    expect(nodes.find(node => node.id === b.nodeId)?.draining).toBe(true)
  })

  it('runs a held singleton on one node and moves it to another when that node lets go', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    const runs: Array<{ node: string; epoch: number; signal: AbortSignal }> = []
    const started = (count: number): Promise<void> => new Promise(resolve => {
      const check = (): void => { if (runs.length >= count) resolve(); else setTimeout(check, 5) }
      check()
    })
    const body = (node: LeaseService) => async (signal: AbortSignal, grant: LeaseGrant): Promise<void> => {
      runs.push({ node: node.nodeId, epoch: grant.epoch, signal })
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    const stopA = a.hold('source:slack', body(a), { ttlMs: h.ttlMs, renewMs: 10 })
    await started(1)
    const stopB = b.hold('source:slack', body(b), { ttlMs: h.ttlMs, renewMs: 10 })
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(runs).toHaveLength(1)
    expect(runs[0]?.node).toBe(a.nodeId)
    await stopA()
    expect(runs[0]?.signal.aborted).toBe(true)
    await started(2)
    expect(runs[1]?.node).toBe(b.nodeId)
    expect(runs[1]?.epoch).toBeGreaterThan(runs[0]?.epoch ?? Infinity)
    await stopB()
  })

  it('releases a held key when the singleton returns by itself, so another node can take it', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    let runs = 0
    const stop = a.hold('source:once', async () => { runs++ }, { ttlMs: 60_000, renewMs: 5_000 })
    const deadline = Date.now() + 2_000
    while (runs === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    let taken = await b.claim('source:once', { ttlMs: h.ttlMs })
    while (!taken.held && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
      taken = await b.claim('source:once', { ttlMs: h.ttlMs })
    }
    expect(taken.held).toBe(true)
    const started = Date.now()
    await stop()
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('stops at once while its claim is in flight or waiting for a held key', async () => {
    const h = harness()
    const [a, b] = await h.nodes(2)
    if (!a || !b) throw new Error('two nodes')
    held(await b.claim('source:busy', { ttlMs: 60_000 }))
    let ran = false
    const stop = a.hold('source:busy', async () => { ran = true }, { ttlMs: h.ttlMs, renewMs: 60_000 })
    const started = Date.now()
    // Stop before the claim answers: the loop must not then sleep a whole renewMs.
    await stop()
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(ran).toBe(false)
  })

  it('aborts the singleton at its deadline even when a renewal never answers', async () => {
    const h = harness()
    const [a] = await h.nodes(1)
    if (!a) throw new Error('one node')
    let signal: AbortSignal | undefined
    const original = a.renew.bind(a)
    a.renew = () => new Promise<undefined>(() => undefined)
    const stop = a.hold('source:hang', async s => {
      signal = s
      await new Promise<void>(resolve => s.addEventListener('abort', () => resolve(), { once: true }))
    }, { ttlMs: 200, renewMs: 10 })
    const deadline = Date.now() + 2_000
    while (!signal?.aborted && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
    expect(signal?.aborted).toBe(true)
    a.renew = original
    void stop()
  })
}
