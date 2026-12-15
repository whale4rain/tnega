import type { Bitmap } from './png.js'

/** A rectangle in image pixels; `x2` and `y2` are exclusive. */
export interface PixelBox {
  x1: number
  y1: number
  x2: number
  y2: number
}

/** Summed RGB difference below which two pixels count as the same (anti-aliasing, cursor blink). */
const SAME = 24

/**
 * The smallest box holding every pixel that differs between two frames of the
 * same size, or `undefined` when nothing differs. Frames of different sizes
 * differ everywhere.
 */
export function changedBox(before: Bitmap, after: Bitmap): PixelBox | undefined {
  if (before.width !== after.width || before.height !== after.height) return { x1: 0, y1: 0, x2: after.width, y2: after.height }
  const { width, height } = after
  let x1 = width
  let y1 = height
  let x2 = -1
  let y2 = -1
  for (let y = 0; y < height; y += 1) {
    let row = y * width * 4
    for (let x = 0; x < width; x += 1, row += 4) {
      const delta = Math.abs((before.data[row] ?? 0) - (after.data[row] ?? 0))
        + Math.abs((before.data[row + 1] ?? 0) - (after.data[row + 1] ?? 0))
        + Math.abs((before.data[row + 2] ?? 0) - (after.data[row + 2] ?? 0))
      if (delta <= SAME) continue
      if (x < x1) x1 = x
      if (x > x2) x2 = x
      if (y < y1) y1 = y
      if (y > y2) y2 = y
    }
  }
  return x2 < 0 ? undefined : { x1, y1, x2: x2 + 1, y2: y2 + 1 }
}

/** `box` grown by `margin` on every side, kept inside the image. */
export function padBox(box: PixelBox, margin: number, width: number, height: number): PixelBox {
  return {
    x1: Math.max(0, box.x1 - margin),
    y1: Math.max(0, box.y1 - margin),
    x2: Math.min(width, box.x2 + margin),
    y2: Math.min(height, box.y2 + margin),
  }
}

export function boxArea(box: PixelBox): number {
  return Math.max(0, box.x2 - box.x1) * Math.max(0, box.y2 - box.y1)
}

/** A copy of the pixels inside `box`, kept inside the image. */
export function crop(bitmap: Bitmap, region: PixelBox): Bitmap {
  const box = padBox(region, 0, bitmap.width, bitmap.height)
  box.x2 = Math.max(box.x1, box.x2)
  box.y2 = Math.max(box.y1, box.y2)
  const width = box.x2 - box.x1
  const height = box.y2 - box.y1
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const from = ((box.y1 + y) * bitmap.width + box.x1) * 4
    data.set(bitmap.data.subarray(from, from + width * 4), y * width * 4)
  }
  return { width, height, data }
}
