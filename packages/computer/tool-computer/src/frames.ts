import type { ComputerScreenshot, ComputerTree } from '@tnega/computer'
import { boxArea, changedBox, crop, decodePng, drawMarks, encodePng, padBox, type Bitmap, type Mark, type PixelBox } from '@tnega/computer-image'

/** Grow the changed box by this much, so the change keeps some context around it. */
const CROP_MARGIN = 24
/** Send a crop only when it is at most this share of the window. */
const CROP_SHARE = 0.5
/** Most marks on one image: more than this hides the window behind tags. */
export const MAX_MARKS = 60
/** Windows whose last frame is kept for the next comparison. */
const MAX_WINDOWS = 8

/** An image ready to attach, with the words that say what it shows. */
export interface Frame {
  /** What the image is, for the result text. */
  note: string
  image?: { mediaType: ComputerScreenshot['mediaType']; data: string }
}

/** Element marks read from a tree with `frames`, in screenshot pixels. */
export interface MarkSet {
  snapshotId: string
  marks: Mark[]
  /** `[N] role "name"` per mark, in tree order. */
  legend: string[]
}

const FRAMED_ROW = /\[(\d+)\](.*?)\s@(-?\d+),(-?\d+) (\d+)x(\d+)\s*$/u

/** The rows of a framed tree read that carry both a token and a box. */
export function marksOf(tree: Pick<ComputerTree, 'snapshotId' | 'markdown'>, width: number, height: number): MarkSet {
  const marks: Mark[] = []
  const legend: string[] = []
  for (const line of tree.markdown.split('\n')) {
    const match = FRAMED_ROW.exec(line)
    if (!match) continue
    const [x, y, w, h] = [Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])]
    // Off-screen or too small to click: a tag there would only cover something else.
    if (w < 4 || h < 4 || x >= width || y >= height || x + w <= 0 || y + h <= 0) continue
    marks.push({ index: Number(match[1]), x, y, width: w, height: h })
    legend.push(`[${match[1]}]${(match[2] ?? '').trimEnd()}`)
    if (marks.length >= MAX_MARKS) break
  }
  return { snapshotId: tree.snapshotId, marks, legend }
}

/**
 * What each window's last screenshot showed the model, so the next one can
 * send only the part that changed. A crop is sent only right after a full
 * frame of the same window: with two images kept on the wire, the model then
 * always has the whole window and the patch on top of it.
 */
export class FrameMemory {
  private readonly frames = new Map<number, Bitmap>()
  /** The last image any computer tool attached: a full frame of a window, or something else. */
  private last: { windowId: number; full: boolean } | undefined

  /** Frame a screenshot taken after an action: the whole window, the part that changed, or nothing new. */
  afterAction(shot: ComputerScreenshot, marks?: MarkSet): Frame {
    const now = decodePng(Buffer.from(shot.data, 'base64'))
    const before = this.frames.get(shot.windowId)
    const fullBefore = this.last?.windowId === shot.windowId && this.last.full
    if (!now) return this.whole(shot, undefined, marks)
    if (before && fullBefore) {
      const changed = changedBox(before, now)
      if (!changed) {
        // Nothing to look at: the last image still shows the window.
        this.remember(shot.windowId, now)
        return { note: `the window looks the same as in the last screenshot (${shot.width}x${shot.height} px), so no new image is attached.` }
      }
      const box = padBox(changed, CROP_MARGIN, now.width, now.height)
      if (boxArea(box) <= CROP_SHARE * now.width * now.height) {
        this.remember(shot.windowId, now)
        this.last = { windowId: shot.windowId, full: false }
        return {
          note: `only the part that changed since the last screenshot: (${box.x1},${box.y1})-(${box.x2},${box.y2}) of the ${shot.width}x${shot.height} px window; the rest looks as before. Points stay full-window pixels.${markNote(marks, box)}`,
          image: { mediaType: 'image/png', data: Buffer.from(encodePng(crop(marked(now, marks), box))).toString('base64') },
        }
      }
    }
    return this.whole(shot, now, marks)
  }

  /** A screenshot the model asked for: always the whole window. */
  whole(shot: ComputerScreenshot, decoded = decodePng(Buffer.from(shot.data, 'base64')), marks?: MarkSet): Frame {
    const size = `${shot.width}x${shot.height} px. Points for this window are pixels of this image.`
    if (decoded) this.remember(shot.windowId, decoded)
    else this.frames.delete(shot.windowId)
    this.last = { windowId: shot.windowId, full: true }
    if (decoded && marks?.marks.length) {
      return {
        note: `${size}${markNote(marks)}`,
        image: { mediaType: 'image/png', data: Buffer.from(encodePng(drawMarks(decoded, marks.marks))).toString('base64') },
      }
    }
    return { note: size, image: { mediaType: shot.mediaType, data: shot.data } }
  }

  /** Another image (a zoom) went out: the next crop would land on top of it, not on the window. */
  other(): void {
    this.last = { windowId: -1, full: false }
  }

  private remember(windowId: number, bitmap: Bitmap): void {
    this.frames.delete(windowId)
    this.frames.set(windowId, bitmap)
    while (this.frames.size > MAX_WINDOWS) {
      const oldest = this.frames.keys().next().value
      if (oldest === undefined) break
      this.frames.delete(oldest)
    }
  }
}

function marked(bitmap: Bitmap, marks: MarkSet | undefined): Bitmap {
  return marks?.marks.length ? drawMarks(bitmap, marks.marks) : bitmap
}

function inside(mark: Mark, box: PixelBox): boolean {
  return mark.x < box.x2 && mark.y < box.y2 && mark.x + mark.width > box.x1 && mark.y + mark.height > box.y1
}

/** The words that turn drawn numbers into element tokens. */
function markNote(marks: MarkSet | undefined, box?: PixelBox): string {
  if (!marks?.marks.length) return ''
  const shown = box ? marks.legend.filter((_row, index) => inside(marks.marks[index]!, box)) : marks.legend
  if (!shown.length) return ''
  return `\nNumbered boxes are elements of snapshot ${marks.snapshotId}: aim with element_token "${marks.snapshotId}:N" rather than pixels.\n${shown.join('\n')}`
}
