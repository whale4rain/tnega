/**
 * Dictation in the browser: record from the microphone, then turn the
 * recording into the 16 kHz mono PCM WAV every recognizer reads, cut into
 * pieces no longer than the recognizer takes. Modelled on DeepSeek Harness's
 * voice input: MediaRecorder captures, Web Audio decodes and resamples.
 */

/** The rate recognizers want; DeepSeek and SenseVoice both read 16 kHz. */
export const SPEECH_RATE = 16_000

/** Why capture failed, for the person's own words. */
export type RecordingFailure = 'unavailable' | 'permission' | 'no-device' | 'empty' | 'interrupted'

export class RecordingError extends Error {
  override name = 'RecordingError'

  constructor(readonly kind: RecordingFailure) {
    super(kind)
  }
}

/** Mono float samples as canonical little-endian PCM16 WAV. */
export function encodeWav(samples: Float32Array, rate = SPEECH_RATE): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(bytes.buffer)
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i) }
  text(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
  }
  return bytes
}

/** Root mean square of `samples[from, to)`. */
function energy(samples: Float32Array, from: number, to: number): number {
  let sum = 0
  for (let i = from; i < to; i++) sum += (samples[i] ?? 0) ** 2
  return Math.sqrt(sum / Math.max(1, to - from))
}

/**
 * Cut a recording into pieces of at most `maxSeconds`, each cut at the
 * quietest moment of the piece's last quarter, so no word is split when there
 * is a pause to cut at.
 */
export function splitAtPauses(samples: Float32Array, rate: number, maxSeconds: number): Float32Array[] {
  const max = Math.floor(maxSeconds * rate)
  if (samples.length <= max) return [samples]
  const window = Math.max(1, Math.floor(rate / 10))
  const pieces: Float32Array[] = []
  let start = 0
  while (samples.length - start > max) {
    const end = start + max
    let cut = end
    let quietest = Infinity
    for (let at = end - window; at >= start + Math.floor(max * 0.75); at -= window) {
      const level = energy(samples, at, at + window)
      if (level < quietest) {
        quietest = level
        cut = at + Math.floor(window / 2)
      }
    }
    pieces.push(samples.subarray(start, cut))
    start = cut
  }
  pieces.push(samples.subarray(start))
  return pieces
}

/** Chinese, Japanese and full-width text: words join with no space. */
const CJK_START = /^[\u3000-\u9fff\uff00-\uffef]/
const CJK_END = /[\u3000-\u9fff\uff00-\uffef]$/

/** Pieces' texts as one: CJK text joins directly, other text with a space. */
export function joinTranscripts(texts: readonly string[]): string {
  let joined = ''
  for (const text of texts.map(each => each.trim()).filter(Boolean)) {
    const glue = !joined || CJK_END.test(joined) || CJK_START.test(text) ? '' : ' '
    joined += glue + text
  }
  return joined
}

/** Put dictated text into a draft at the caret, with a space on either side where words would touch. */
export function insertDictation(draft: string, caret: number, text: string): { text: string; caret: number } {
  const at = Math.max(0, Math.min(caret, draft.length))
  const before = draft.slice(0, at)
  const after = draft.slice(at)
  const lead = before && !/\s$/.test(before) && !CJK_START.test(text) ? ' ' : ''
  const trail = after && !/^\s/.test(after) ? ' ' : ''
  const inserted = `${lead}${text}${trail}`
  return { text: before + inserted + after, caret: at + lead.length + text.length }
}

/** Decode a recording and resample it to 16 kHz mono. */
async function toSpeechSamples(blob: Blob): Promise<Float32Array> {
  const data = await blob.arrayBuffer()
  const decoder = new AudioContext()
  let decoded: AudioBuffer
  try {
    decoded = await decoder.decodeAudioData(data)
  } finally {
    void decoder.close()
  }
  const frames = Math.max(1, Math.ceil(decoded.duration * SPEECH_RATE))
  const offline = new OfflineAudioContext(1, frames, SPEECH_RATE)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start()
  const rendered = await offline.startRendering()
  return rendered.getChannelData(0)
}

/** One microphone capture: start, watch its level, then finish into WAV pieces or cancel. */
export class Recording {
  private stream: MediaStream | undefined
  private recorder: MediaRecorder | undefined
  private context: AudioContext | undefined
  private analyser: AnalyserNode | undefined
  private readonly buffer = new Float32Array(512)
  private chunks: Blob[] = []
  private released = false
  readonly startedAt = Date.now()

  /** Ask for the microphone and start recording. */
  async start(onInterrupted: () => void): Promise<void> {
    const devices: MediaDevices | undefined = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
    if (!devices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new RecordingError('unavailable')
    let stream: MediaStream
    try {
      stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
    } catch (error) {
      if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) throw new RecordingError('permission')
      if (error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'OverconstrainedError')) throw new RecordingError('no-device')
      throw error
    }
    if (this.released) {
      for (const track of stream.getTracks()) track.stop()
      return
    }
    this.stream = stream
    this.context = new AudioContext()
    this.analyser = this.context.createAnalyser()
    this.analyser.fftSize = this.buffer.length
    this.context.createMediaStreamSource(stream).connect(this.analyser)
    for (const track of stream.getTracks()) track.addEventListener('ended', () => { if (!this.released) onInterrupted() })
    this.recorder = new MediaRecorder(stream)
    this.recorder.ondataavailable = event => { if (event.data.size > 0) this.chunks.push(event.data) }
    this.recorder.start(1000)
  }

  /** The microphone's level now, 0 to about 1. */
  level(): number {
    if (!this.analyser) return 0
    this.analyser.getFloatTimeDomainData(this.buffer)
    return Math.min(1, energy(this.buffer, 0, this.buffer.length) * 4)
  }

  /** Stop and hand back the recording as WAV pieces of at most `maxSeconds` each. */
  async finish(maxSeconds: number): Promise<Blob[]> {
    const recorder = this.recorder
    if (!recorder) throw new RecordingError('empty')
    const stopped = new Promise<void>(resolve => recorder.addEventListener('stop', () => resolve(), { once: true }))
    if (recorder.state !== 'inactive') recorder.stop()
    await stopped
    const type = this.chunks[0]?.type || recorder.mimeType
    const blob = new Blob(this.chunks, type ? { type } : {})
    await this.release()
    if (!blob.size) throw new RecordingError('empty')
    const samples = await toSpeechSamples(blob)
    // Leave a little room under the limit for the recognizer's own rounding.
    return splitAtPauses(samples, SPEECH_RATE, Math.max(5, maxSeconds - 5)).map(piece => new Blob([encodeWav(piece)], { type: 'audio/wav' }))
  }

  /** Let go of the microphone; safe to call more than once. */
  async release(): Promise<void> {
    this.released = true
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop()
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    this.stream = undefined
    this.analyser = undefined
    const context = this.context
    this.context = undefined
    if (context && context.state !== 'closed') await context.close().catch(() => undefined)
  }
}
