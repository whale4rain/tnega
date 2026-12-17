import { describe, expect, it } from 'vitest'
import { encodeWav, insertDictation, joinTranscripts, splitAtPauses } from '../src/dictation.js'

describe('dictation audio', () => {
  it('encodes 16 kHz mono PCM16 WAV with a consistent header', () => {
    const bytes = encodeWav(new Float32Array([0, 1, -1, 0.5]))
    const view = new DataView(bytes.buffer)
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE')
    expect(view.getUint32(4, true)).toBe(bytes.length - 8)
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint32(24, true)).toBe(16_000)
    expect(view.getUint16(34, true)).toBe(16)
    expect(view.getUint32(40, true)).toBe(8)
    expect([1, 2, 3].map(index => view.getInt16(44 + index * 2, true))).toEqual([32767, -32768, 16384])
  })

  it('leaves a short recording whole', () => {
    const samples = new Float32Array(100)
    expect(splitAtPauses(samples, 10, 20)).toEqual([samples])
  })

  it('cuts a long recording at a pause, never past the limit', () => {
    const rate = 100
    // 25 s of "speech" with one quiet second at 8-9 s.
    const samples = new Float32Array(25 * rate).map((_, index) => index >= 8 * rate && index < 9 * rate ? 0 : 0.5)
    const pieces = splitAtPauses(samples, rate, 10)
    expect(pieces.reduce((sum, piece) => sum + piece.length, 0)).toBe(samples.length)
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(10 * rate)
    // The first cut lands inside the pause, not at the 10 s limit.
    expect(pieces[0]!.length).toBeGreaterThanOrEqual(8 * rate)
    expect(pieces[0]!.length).toBeLessThan(9 * rate)
  })
})

describe('dictated text', () => {
  it('joins pieces with spaces, and Chinese without', () => {
    expect(joinTranscripts(['Check the build', ' and tell me. '])).toBe('Check the build and tell me.')
    expect(joinTranscripts(['帮我看看构建', '为什么失败。'])).toBe('帮我看看构建为什么失败。')
    expect(joinTranscripts(['', 'one'])).toBe('one')
  })

  it('goes in at the caret with spaces where words would touch', () => {
    expect(insertDictation('', 0, 'Hello.')).toEqual({ text: 'Hello.', caret: 6 })
    expect(insertDictation('Fix it', 6, 'on main.')).toEqual({ text: 'Fix it on main.', caret: 15 })
    expect(insertDictation('Fix  please', 4, 'it')).toEqual({ text: 'Fix it please', caret: 6 })
    expect(insertDictation('Fix please', 3, 'it')).toEqual({ text: 'Fix it please', caret: 6 })
    expect(insertDictation('看看', 2, '构建')).toEqual({ text: '看看构建', caret: 4 })
  })
})
