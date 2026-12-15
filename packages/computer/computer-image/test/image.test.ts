import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { boxArea, changedBox, crop, decodePng, drawMarks, encodePng, padBox, type Bitmap } from '../src/index.js'

function blank(width: number, height: number, value = 240): Bitmap {
  const data = new Uint8Array(width * height * 4).fill(value)
  for (let at = 3; at < data.length; at += 4) data[at] = 255
  return { width, height, data }
}

function paint(bitmap: Bitmap, x1: number, y1: number, x2: number, y2: number, value: number): void {
  for (let y = y1; y < y2; y += 1) {
    for (let x = x1; x < x2; x += 1) {
      const at = (y * bitmap.width + x) * 4
      bitmap.data[at] = bitmap.data[at + 1] = bitmap.data[at + 2] = value
    }
  }
}

/** A PNG with one hand-picked filter per row, the way encoders other than ours write them. */
function filteredPng(width: number, rows: Array<{ filter: number; bytes: number[] }>): Uint8Array {
  const raw = Uint8Array.from(rows.flatMap(row => [row.filter, ...row.bytes]))
  const header = new Uint8Array(13)
  new DataView(header.buffer).setUint32(0, width)
  new DataView(header.buffer).setUint32(4, rows.length)
  header[8] = 8
  header[9] = 0
  const encoded = encodePng(blank(1, 1))
  // Reuse our own chunk layout by splicing a grey IHDR and these rows into a valid file.
  const signature = encoded.subarray(0, 8)
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))])
}

function chunk(name: string, body: Uint8Array): Uint8Array {
  const out = Buffer.alloc(12 + body.length)
  out.writeUInt32BE(body.length, 0)
  out.write(name, 4, 'ascii')
  Buffer.from(body).copy(out, 8)
  // The reader does not check CRCs, so zero is fine here.
  return out
}

describe('png', () => {
  it('round-trips pixels through encode and decode', () => {
    const image = blank(37, 11)
    paint(image, 3, 2, 20, 9, 17)
    const decoded = decodePng(encodePng(image))
    expect(decoded?.width).toBe(37)
    expect(decoded?.height).toBe(11)
    expect(decoded?.data).toEqual(image.data)
  })

  it('reads every row filter', () => {
    const png = filteredPng(3, [
      { filter: 0, bytes: [10, 20, 30] },
      { filter: 1, bytes: [10, 10, 10] },
      { filter: 2, bytes: [1, 2, 3] },
      { filter: 3, bytes: [5, 5, 5] },
      { filter: 4, bytes: [0, 1, 0] },
    ])
    const decoded = decodePng(png)
    const grey = (row: number) => [0, 1, 2].map(x => decoded?.data[(row * 3 + x) * 4])
    expect(grey(0)).toEqual([10, 20, 30])
    expect(grey(1)).toEqual([10, 20, 30])
    expect(grey(2)).toEqual([11, 22, 33])
    // Average: (left + up) >> 1 plus the byte.
    expect(grey(3)).toEqual([10, 21, 32])
    // Paeth picks the closest of left, up and up-left.
    expect(grey(4)).toEqual([10, 22, 32])
  })

  it('refuses to inflate past what the header needs', () => {
    const header = new Uint8Array(13)
    new DataView(header.buffer).setUint32(0, 1)
    new DataView(header.buffer).setUint32(4, 1)
    header[8] = 8
    header[9] = 0
    // One grey pixel needs 2 bytes; this stream holds a megabyte of zeros.
    const bomb = Buffer.concat([encodePng(blank(1, 1)).subarray(0, 8), chunk('IHDR', header), chunk('IDAT', deflateSync(new Uint8Array(1 << 20))), chunk('IEND', new Uint8Array(0))])
    expect(decodePng(bomb)).toBeUndefined()
  })

  it('declines what it cannot read instead of throwing', () => {
    expect(decodePng(Uint8Array.from([1, 2, 3]))).toBeUndefined()
    expect(decodePng(Buffer.from('/9j/4AAQ', 'base64'))).toBeUndefined()
  })
})

describe('pixels', () => {
  it('finds the box that changed, and nothing when the frames match', () => {
    const before = blank(100, 60)
    const after = blank(100, 60)
    expect(changedBox(before, after)).toBeUndefined()
    paint(after, 40, 10, 52, 30, 0)
    const box = changedBox(before, after)
    expect(box).toEqual({ x1: 40, y1: 10, x2: 52, y2: 30 })
    expect(boxArea(box!)).toBe(240)
    expect(padBox(box!, 50, 100, 60)).toEqual({ x1: 0, y1: 0, x2: 100, y2: 60 })
  })

  it('ignores differences too faint to see', () => {
    const after = blank(10, 10)
    paint(after, 0, 0, 10, 10, 246)
    expect(changedBox(blank(10, 10), after)).toBeUndefined()
  })

  it('keeps a crop and an off-screen mark inside the image', () => {
    const image = blank(10, 10)
    expect(crop(image, { x1: -5, y1: 8, x2: 50, y2: 30 })).toMatchObject({ width: 10, height: 2 })
    const started = Date.now()
    drawMarks(image, [{ index: 1, x: -1_000_000, y: 2, width: 2_000_000, height: 4 }])
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('crops the pixels inside a box', () => {
    const image = blank(20, 20)
    paint(image, 5, 5, 6, 6, 1)
    const piece = crop(image, { x1: 4, y1: 4, x2: 8, y2: 7 })
    expect(piece.width).toBe(4)
    expect(piece.height).toBe(3)
    expect(piece.data[(1 * 4 + 1) * 4]).toBe(1)
    expect(piece.data[0]).toBe(240)
  })
})

describe('marks', () => {
  it('draws a box and a numbered tag without touching the original', () => {
    const image = blank(120, 80)
    const marked = drawMarks(image, [{ index: 12, x: 30, y: 40, width: 50, height: 20 }])
    expect(image.data.every((value, at) => at % 4 === 3 ? value === 255 : value === 240)).toBe(true)
    const red = (x: number, y: number) => marked.data[(y * 120 + x) * 4]
    // The outline's corners.
    expect(red(30, 40)).toBe(214)
    expect(red(79, 59)).toBe(214)
    // Inside the box stays as it was.
    expect(red(50, 50)).toBe(240)
    // The tag sits above the box and holds white digit pixels.
    const tag = crop(marked, { x1: 30, y1: 26, x2: 50, y2: 40 })
    expect(Array.from(tag.data).some((value, at) => at % 4 === 0 && value === 255)).toBe(true)
  })
})
