import { crc32, deflateSync, inflateSync } from 'node:zlib'

/** Pixels as 8-bit RGBA rows, top to bottom. */
export interface Bitmap {
  width: number
  height: number
  /** `width * height * 4` bytes. */
  data: Uint8Array
}

const SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10])

/** Bytes per pixel of each colour type at 8 bits per sample. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

/** Largest image this decodes: a screenshot, not a poster. */
const MAX_PIXELS = 40_000_000

/**
 * Decode a PNG into RGBA, or `undefined` when it is not one this reads:
 * interlaced, 1/2/4-bit, or malformed. Callers fall back to the original image,
 * so an unusual file costs savings, never the picture.
 */
export function decodePng(bytes: Uint8Array): Bitmap | undefined {
  try {
    return decode(bytes)
  } catch {
    return undefined
  }
}

function decode(bytes: Uint8Array): Bitmap | undefined {
  if (bytes.length < 8 || SIGNATURE.some((value, index) => bytes[index] !== value)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  let depth = 0
  let type = -1
  let palette: Uint8Array | undefined
  let transparency: Uint8Array | undefined
  const parts: Uint8Array[] = []
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset)
    // A chunk that claims more bytes than the file has is a broken file.
    if (offset + 12 + length > bytes.length) return undefined
    const name = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    const body = bytes.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (name === 'IHDR') {
      if (body.length !== 13) return undefined
      const header = new DataView(body.buffer, body.byteOffset, body.byteLength)
      width = header.getUint32(0)
      height = header.getUint32(4)
      depth = body[8] ?? 0
      type = body[9] ?? -1
      // Compression and filter method 0 are the only ones PNG defines; interlaced files are not read.
      if (body[10] !== 0 || body[11] !== 0 || body[12] !== 0) return undefined
    } else if (name === 'PLTE') palette = body
    else if (name === 'tRNS') transparency = body
    else if (name === 'IDAT') parts.push(body)
    else if (name === 'IEND') break
  }
  const channels = CHANNELS[type]
  if (!channels || (depth !== 8 && depth !== 16) || !width || !height || width * height > MAX_PIXELS) return undefined
  if (type === 3 && (!palette || depth !== 8)) return undefined
  const sample = depth / 8
  const stride = width * channels * sample
  // Never inflate past what the header's size needs: a tiny file must not expand into gigabytes.
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: (stride + 1) * height })
  if (raw.length < (stride + 1) * height) return undefined
  const rows = unfilter(raw, stride, height, channels * sample)
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = y * stride + x * channels * sample
      const to = (y * width + x) * 4
      const at = (channel: number): number => rows[from + channel * sample] ?? 0
      if (type === 3) {
        const index = at(0)
        data[to] = palette?.[index * 3] ?? 0
        data[to + 1] = palette?.[index * 3 + 1] ?? 0
        data[to + 2] = palette?.[index * 3 + 2] ?? 0
        data[to + 3] = transparency?.[index] ?? 255
      } else if (type === 0 || type === 4) {
        data[to] = data[to + 1] = data[to + 2] = at(0)
        data[to + 3] = type === 4 ? at(1) : 255
      } else {
        data[to] = at(0)
        data[to + 1] = at(1)
        data[to + 2] = at(2)
        data[to + 3] = type === 6 ? at(3) : 255
      }
    }
  }
  return { width, height, data }
}

/** Undo the per-row filters in place; `bpp` is bytes per pixel. */
function unfilter(raw: Uint8Array, stride: number, height: number, bpp: number): Uint8Array {
  const out = new Uint8Array(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const row = y * stride
    const prior = row - stride
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? out[row + x - bpp] ?? 0 : 0
      const b = y > 0 ? out[prior + x] ?? 0 : 0
      const c = y > 0 && x >= bpp ? out[prior + x - bpp] ?? 0 : 0
      const value = line[x] ?? 0
      let predicted = 0
      if (filter === 1) predicted = a
      else if (filter === 2) predicted = b
      else if (filter === 3) predicted = (a + b) >> 1
      else if (filter === 4) predicted = paeth(a, b, c)
      else if (filter !== 0) throw new Error(`unknown PNG filter ${String(filter)}`)
      out[row + x] = (value + predicted) & 0xff
    }
  }
  return out
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** Encode RGBA as an 8-bit RGB PNG (screenshots carry no transparency worth keeping). */
export function encodePng(bitmap: Bitmap): Uint8Array {
  const { width, height, data } = bitmap
  const stride = width * 3
  const raw = new Uint8Array((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1)
    // Sub filter: flat screen areas become runs of zeros, which deflate well.
    raw[row] = 1
    for (let x = 0; x < width; x += 1) {
      const from = (y * width + x) * 4
      for (let channel = 0; channel < 3; channel += 1) {
        const value = data[from + channel] ?? 0
        const left = x > 0 ? data[from - 4 + channel] ?? 0 : 0
        raw[row + 1 + x * 3 + channel] = (value - left) & 0xff
      }
    }
  }
  const header = new Uint8Array(13)
  const view = new DataView(header.buffer)
  view.setUint32(0, width)
  view.setUint32(4, height)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 6 })), chunk('IEND', new Uint8Array(0))])
}

function chunk(name: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, body.length)
  for (let index = 0; index < 4; index += 1) out[4 + index] = name.charCodeAt(index)
  out.set(body, 8)
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)))
  return out
}
