import { describe, expect, it } from 'vitest'
import { SlotGate } from '../src/slots.js'

describe('active slots', () => {
  it('lets as many calls run as there are slots and queues the rest in order', async () => {
    const gate = new SlotGate(2)
    const first = await gate.take()
    const second = await gate.take()
    const order: string[] = []
    const third = gate.take().then(give => { order.push('third'); return give })
    const fourth = gate.take().then(give => { order.push('fourth'); return give })
    await Promise.resolve()
    expect(gate.inUse).toBe(2)
    expect(gate.waiting).toBe(2)
    first()
    first()
    const giveThird = await third
    expect(order).toEqual(['third'])
    expect(gate.inUse).toBe(2)
    second()
    const giveFourth = await fourth
    giveThird()
    giveFourth()
    expect(gate.inUse).toBe(0)
    expect(gate.waiting).toBe(0)
  })

  it('drops a waiting call that is aborted, and keeps the count right', async () => {
    const gate = new SlotGate(1)
    const held = await gate.take()
    const abort = new AbortController()
    const waiting = gate.take(abort.signal)
    abort.abort(new Error('stop'))
    await expect(waiting).rejects.toThrow('stop')
    expect(gate.waiting).toBe(0)
    held()
    expect(gate.inUse).toBe(0)
    ;(await gate.take())()
  })

  it('refuses a size that is not a positive whole number', () => {
    expect(() => new SlotGate(0)).toThrow(RangeError)
  })
})
