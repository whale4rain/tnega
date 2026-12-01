/**
 * Active slots (v2 gateway and box scheduling §3.2): how many boxes may run a
 * tool call at once on this host, about one per vCPU. A box waiting for the
 * model holds no slot. The budget is soft: a call waits its turn for a slot
 * instead of failing.
 */
export class SlotGate {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(readonly size: number) {
    if (!Number.isInteger(size) || size < 1) throw new RangeError(`active slots must be a positive whole number, not ${size}`)
  }

  get inUse(): number {
    return this.active
  }

  get waiting(): number {
    return this.queue.length
  }

  /** Wait for a slot. `release` gives it back (once); `waited` says whether the call had to queue. */
  async take(signal?: AbortSignal): Promise<{ release: () => void; waited: boolean }> {
    if (this.active < this.size) {
      this.active++
      return { release: this.giver(), waited: false }
    }
    signal?.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const turn = (): void => {
        signal?.removeEventListener('abort', abort)
        resolve()
      }
      const abort = (): void => {
        const index = this.queue.indexOf(turn)
        if (index >= 0) this.queue.splice(index, 1)
        reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted while waiting for a slot'))
      }
      this.queue.push(turn)
      signal?.addEventListener('abort', abort, { once: true })
    })
    // The slot was handed over by the one who gave it back: `active` did not drop.
    return { release: this.giver(), waited: true }
  }

  private giver(): () => void {
    let given = false
    return () => {
      if (given) return
      given = true
      const next = this.queue.shift()
      if (next) next()
      else this.active--
    }
  }
}
