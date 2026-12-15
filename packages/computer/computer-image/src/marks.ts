import type { Bitmap } from './png.js'

/** One numbered box to draw: an element's index and its frame in image pixels. */
export interface Mark {
  index: number
  x: number
  y: number
  width: number
  height: number
}

/** 3x5 digits, one row per string, `#` lit. Drawn at 2x, so a label is 10 px tall. */
const DIGITS: readonly (readonly string[])[] = [
  ['###', '#.#', '#.#', '#.#', '###'],
  ['.#.', '##.', '.#.', '.#.', '###'],
  ['###', '..#', '###', '#..', '###'],
  ['###', '..#', '###', '..#', '###'],
  ['#.#', '#.#', '###', '..#', '..#'],
  ['###', '#..', '###', '..#', '###'],
  ['###', '#..', '###', '#.#', '###'],
  ['###', '..#', '.#.', '.#.', '.#.'],
  ['###', '#.#', '###', '#.#', '###'],
  ['###', '#.#', '###', '..#', '###'],
]

const SCALE = 2
const PAD = 2
const LABEL_HEIGHT = 5 * SCALE + PAD * 2

/** Saturated magenta reads on light and dark interfaces alike, and few apps use it. */
const INK: readonly [number, number, number] = [214, 0, 120]
const PAPER: readonly [number, number, number] = [255, 255, 255]

/**
 * Draw each mark as a thin box with its number on a tag at the top-left corner
 * (above the box when there is room, inside it otherwise). Draws on a copy.
 */
export function drawMarks(bitmap: Bitmap, marks: readonly Mark[]): Bitmap {
  const out: Bitmap = { width: bitmap.width, height: bitmap.height, data: new Uint8Array(bitmap.data) }
  for (const mark of marks) outline(out, mark)
  // Tags after every outline, so no box crosses a number.
  for (const mark of marks) tag(out, mark)
  return out
}

function put(bitmap: Bitmap, x: number, y: number, colour: readonly [number, number, number]): void {
  if (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height) return
  const at = (y * bitmap.width + x) * 4
  bitmap.data[at] = colour[0]
  bitmap.data[at + 1] = colour[1]
  bitmap.data[at + 2] = colour[2]
  bitmap.data[at + 3] = 255
}

function fill(bitmap: Bitmap, x: number, y: number, width: number, height: number, colour: readonly [number, number, number]): void {
  for (let row = y; row < y + height; row += 1) {
    for (let column = x; column < x + width; column += 1) put(bitmap, column, row, colour)
  }
}

function outline(bitmap: Bitmap, mark: Mark): void {
  const x2 = mark.x + mark.width - 1
  const y2 = mark.y + mark.height - 1
  // Walk only the part inside the image: a box far off-screen costs nothing.
  for (let x = Math.max(0, mark.x); x <= Math.min(bitmap.width - 1, x2); x += 1) {
    put(bitmap, x, mark.y, INK)
    put(bitmap, x, y2, INK)
  }
  for (let y = Math.max(0, mark.y); y <= Math.min(bitmap.height - 1, y2); y += 1) {
    put(bitmap, mark.x, y, INK)
    put(bitmap, x2, y, INK)
  }
}

function tag(bitmap: Bitmap, mark: Mark): void {
  const digits = String(Math.max(0, Math.floor(mark.index))).split('').map(Number)
  const width = digits.length * (3 * SCALE + SCALE) - SCALE + PAD * 2
  const x = Math.min(Math.max(0, mark.x), Math.max(0, bitmap.width - width))
  const y = mark.y >= LABEL_HEIGHT ? mark.y - LABEL_HEIGHT : Math.max(0, mark.y)
  fill(bitmap, x, y, width, LABEL_HEIGHT, INK)
  digits.forEach((digit, place) => {
    const glyph = DIGITS[digit] ?? DIGITS[0]!
    const left = x + PAD + place * (3 * SCALE + SCALE)
    glyph.forEach((row, line) => {
      for (let column = 0; column < row.length; column += 1) {
        if (row[column] === '#') fill(bitmap, left + column * SCALE, y + PAD + line * SCALE, SCALE, SCALE, PAPER)
      }
    })
  })
}
