import { describe, expect, it } from 'vitest'
import { pcmToFloat, resample, takeClauses, TurnDetector } from '../src/voice-mode.js'

describe('turn detection', () => {
  const feed = (detector: TurnDetector, level: number, blocks: number) => {
    const events: string[] = []
    for (let i = 0; i < blocks; i++) {
      const event = detector.push(level)
      if (event !== 'none') events.push(event)
    }
    return events
  }

  it('starts on speech above the room and ends after 700 ms of quiet', () => {
    const detector = new TurnDetector()
    expect(feed(detector, 0.004, 50)).toEqual([])
    expect(feed(detector, 0.1, 30)).toEqual(['start'])
    expect(feed(detector, 0.004, 34)).toEqual([])
    expect(feed(detector, 0.004, 1)).toEqual(['end'])
  })

  it('throws away a short burst', () => {
    const detector = new TurnDetector()
    feed(detector, 0.004, 20)
    expect([...feed(detector, 0.1, 5), ...feed(detector, 0.004, 40)]).toEqual(['start', 'discard'])
  })

  it('needs a louder voice while tnega is speaking', () => {
    const detector = new TurnDetector()
    feed(detector, 0.004, 50)
    detector.guard = 2.5
    expect(feed(detector, 0.02, 10)).toEqual([])
    expect(feed(detector, 0.1, 10)).toEqual(['start'])
  })
})

describe('speaking text as it streams', () => {
  it('speaks whole sentences and waits for the rest', () => {
    expect(takeClauses('Sure. The build failed because')).toEqual({ clauses: ['Sure.'], rest: 'The build failed because' })
    expect(takeClauses('Version 3.5 is out')).toEqual({ clauses: [], rest: 'Version 3.5 is out' })
    expect(takeClauses('好的。我来看看')).toEqual({ clauses: ['好的。'], rest: '我来看看' })
  })

  it('lets a long clause go at a comma, and flushes at the end', () => {
    const long = 'The tests fail because the fixture lost its speech feature flag, so the composer never shows the microphone and'
    const { clauses, rest } = takeClauses(long)
    expect(clauses).toEqual(['The tests fail because the fixture lost its speech feature flag,'])
    expect(takeClauses(rest, true).clauses).toEqual(['so the composer never shows the microphone and'])
  })
})

describe('audio', () => {
  it('resamples to 16 kHz', () => {
    expect(resample(new Float32Array(48_000), 48_000).length).toBe(16_000)
    expect(resample(new Float32Array([0, 1]), 16_000)).toEqual(new Float32Array([0, 1]))
  })

  it('reads PCM across odd chunk boundaries', () => {
    const first = pcmToFloat(new Uint8Array([0x00, 0x40, 0x00]))
    expect(Array.from(first.samples)).toEqual([0.5])
    const second = pcmToFloat(new Uint8Array([0xc0]), first.carry)
    expect(Array.from(second.samples)).toEqual([-0.5])
    expect(second.carry).toBeUndefined()
  })
})
