/**
 * Voice mode in the browser: an always-open microphone that finds where the
 * person starts and stops talking, and a player for the talker's speech that
 * stops the moment the person talks over it.
 */
import { SPEECH_RATE } from './dictation.js'

/** How the listener decides speech from silence. */
export interface TurnDetection {
  /** Silence this long ends an utterance. */
  endSilenceMs: number
  /** Shorter bursts (a cough, a click) are not an utterance. */
  minSpeechMs: number
  /** Audio kept from before speech was noticed, so the first syllable is not cut. */
  prerollMs: number
  /** Speech must be this much louder than the room's noise floor. */
  ratio: number
  /** And never quieter than this RMS level. */
  floor: number
}

export const DEFAULT_TURN_DETECTION: TurnDetection = { endSilenceMs: 700, minSpeechMs: 250, prerollMs: 300, ratio: 3, floor: 0.012 }

/** One step of the turn detector over a 20 ms block. */
export type DetectorEvent = 'none' | 'start' | 'end' | 'discard'

/**
 * Energy-based turn detection with an adaptive noise floor: pure, so it can
 * be tested without a microphone. Feed it one RMS level per block.
 */
export class TurnDetector {
  private noise = 0.005
  private speaking = false
  private loudMs = 0
  private quietMs = 0
  private speechMs = 0
  /** Raised while tnega speaks, so its own voice leaking past echo cancellation does not count. */
  guard = 1

  constructor(private readonly options: TurnDetection = DEFAULT_TURN_DETECTION, private readonly blockMs = 20) {}

  get active(): boolean {
    return this.speaking
  }

  threshold(): number {
    return Math.max(this.options.floor, this.noise * this.options.ratio) * this.guard
  }

  push(level: number): DetectorEvent {
    const threshold = this.threshold()
    const loud = level > threshold
    if (!this.speaking) {
      // The room's noise floor follows quiet blocks only.
      if (!loud) this.noise = this.noise * 0.95 + level * 0.05
      this.loudMs = loud ? this.loudMs + this.blockMs : 0
      if (this.loudMs >= 60) {
        this.speaking = true
        this.quietMs = 0
        this.speechMs = this.loudMs
        return 'start'
      }
      return 'none'
    }
    if (level > threshold * 0.6) {
      this.quietMs = 0
      this.speechMs += this.blockMs
    } else {
      this.quietMs += this.blockMs
    }
    if (this.quietMs >= this.options.endSilenceMs) {
      this.speaking = false
      this.loudMs = 0
      return this.speechMs >= this.options.minSpeechMs ? 'end' : 'discard'
    }
    return 'none'
  }

  /** Forget an utterance in progress (tnega was interrupted, or the mode ended). */
  reset(): void {
    this.speaking = false
    this.loudMs = 0
    this.quietMs = 0
    this.speechMs = 0
  }
}

/** Linear resampling to the recognizer's 16 kHz. */
export function resample(samples: Float32Array, from: number, to = SPEECH_RATE): Float32Array {
  if (from === to) return samples
  const length = Math.max(1, Math.round(samples.length * to / from))
  const out = new Float32Array(length)
  const step = from / to
  for (let i = 0; i < length; i++) {
    const at = i * step
    const left = Math.floor(at)
    const right = Math.min(samples.length - 1, left + 1)
    const weight = at - left
    out[i] = (samples[left] ?? 0) * (1 - weight) + (samples[right] ?? 0) * weight
  }
  return out
}

/** A sentence ends here: Latin punctuation then a space, CJK punctuation, or a line break. */
const SENTENCE_END = /[.!?…]["'”’)\]]*\s|[。！？]["'”’）]*|\n/
/** A long clause may go early at a comma. */
const CLAUSE_END = /[,;:]\s|[，；：、]/

/**
 * Cut streamed text into pieces worth speaking now: whole sentences, or a
 * long clause at a comma, so speech can start before the reply is written.
 * `final` flushes what is left. Returns the pieces and the text still waiting.
 */
export function takeClauses(text: string, final = false): { clauses: string[]; rest: string } {
  const clauses: string[] = []
  let rest = text
  for (;;) {
    const sentence = SENTENCE_END.exec(rest)
    let cut = sentence ? sentence.index + sentence[0].length : -1
    if (cut < 0 && rest.length > 80) {
      const clause = CLAUSE_END.exec(rest.slice(40))
      if (clause) cut = 40 + clause.index + clause[0].length
    }
    if (cut < 0) break
    const piece = rest.slice(0, cut).trim()
    rest = rest.slice(cut)
    if (piece) clauses.push(piece)
  }
  if (final) {
    if (rest.trim()) clauses.push(rest.trim())
    rest = ''
  }
  return { clauses, rest }
}

/** Little-endian 16-bit PCM bytes as floats; an odd trailing byte is returned for the next chunk. */
export function pcmToFloat(bytes: Uint8Array, carry?: Uint8Array): { samples: Float32Array; carry: Uint8Array | undefined } {
  const joined = carry?.length ? new Uint8Array([...carry, ...bytes]) : bytes
  const even = joined.length - (joined.length % 2)
  const view = new DataView(joined.buffer, joined.byteOffset, even)
  const samples = new Float32Array(even / 2)
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768
  return { samples, carry: even < joined.length ? joined.slice(even) : undefined }
}

const WORKLET = `class TnegaTap extends AudioWorkletProcessor {
  process(inputs) { const input = inputs[0]; if (input && input[0]) this.port.postMessage(input[0].slice(0)); return true }
}
registerProcessor('tnega-tap', TnegaTap)`

export interface ListenerEvents {
  onSpeechStart: () => void
  /** One finished utterance, as 16 kHz mono samples. */
  onUtterance: (samples: Float32Array) => void
  onLevel?: (level: number) => void
}

/** The open microphone of voice mode. */
export class Listener {
  private stream: MediaStream | undefined
  private context: AudioContext | undefined
  private node: AudioWorkletNode | undefined
  private readonly detector = new TurnDetector()
  private block: number[] = []
  private blockSize = 960
  private preroll: Float32Array[] = []
  private utterance: Float32Array[] = []
  private rate = 48_000
  private stopped = false
  muted = false

  constructor(private readonly events: ListenerEvents) {}

  /** Make tnega's own voice harder to mistake for the person's while it speaks. */
  set guarded(on: boolean) {
    this.detector.guard = on ? 2.5 : 1
  }

  async start(): Promise<void> {
    const devices: MediaDevices | undefined = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
    if (!devices?.getUserMedia || typeof AudioWorkletNode === 'undefined') throw new Error('unavailable')
    const stream = await devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
    this.stream = stream
    // Stopped while the permission prompt was open: let go at once.
    if (this.stopped) {
      await this.stop()
      return
    }
    const context = new AudioContext()
    this.context = context
    this.rate = context.sampleRate
    this.blockSize = Math.round(this.rate / 50)
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }))
    try {
      await context.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL(url)
    }
    if (this.stopped) {
      await this.stop()
      return
    }
    this.node = new AudioWorkletNode(context, 'tnega-tap')
    this.node.port.onmessage = (event: MessageEvent<Float32Array>) => this.take(event.data)
    context.createMediaStreamSource(this.stream).connect(this.node)
  }

  private take(frame: Float32Array): void {
    for (const sample of frame) {
      this.block.push(sample)
      if (this.block.length >= this.blockSize) this.flush()
    }
  }

  private flush(): void {
    const block = Float32Array.from(this.block)
    this.block = []
    let sum = 0
    for (const sample of block) sum += sample * sample
    const level = Math.sqrt(sum / block.length)
    this.events.onLevel?.(level)
    if (this.muted) {
      this.detector.reset()
      this.utterance = []
      return
    }
    const event = this.detector.push(level)
    if (event === 'start') {
      this.utterance = [...this.preroll, block]
      this.events.onSpeechStart()
    } else if (this.detector.active) {
      this.utterance.push(block)
    } else if (event === 'end') {
      const total = this.utterance.reduce((sum, each) => sum + each.length, 0)
      const joined = new Float32Array(total)
      let at = 0
      for (const each of this.utterance) {
        joined.set(each, at)
        at += each.length
      }
      this.utterance = []
      this.events.onUtterance(resample(joined, this.rate))
    } else if (event === 'discard') {
      this.utterance = []
    }
    this.preroll.push(block)
    const keep = Math.ceil(DEFAULT_TURN_DETECTION.prerollMs / 20)
    if (this.preroll.length > keep) this.preroll.splice(0, this.preroll.length - keep)
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.node?.port.close()
    this.node?.disconnect()
    for (const track of this.stream?.getTracks() ?? []) track.stop()
    const context = this.context
    this.context = undefined
    this.stream = undefined
    if (context && context.state !== 'closed') await context.close().catch(() => undefined)
  }
}

/** Plays streamed PCM pieces one after another, and stops at once when asked. */
export class Player {
  private context: AudioContext | undefined
  private sources = new Set<AudioBufferSourceNode>()
  private next = 0

  private audio(): AudioContext {
    if (!this.context || this.context.state === 'closed') this.context = new AudioContext()
    return this.context
  }

  /** Must run inside a click once, so browsers allow sound later. */
  async unlock(): Promise<void> {
    const context = this.audio()
    if (context.state === 'suspended') await context.resume().catch(() => undefined)
  }

  /** Queue samples to play after what is already queued; resolves when they finish. */
  play(samples: Float32Array, rate: number): Promise<void> {
    const context = this.audio()
    const buffer = context.createBuffer(1, samples.length, rate)
    buffer.copyToChannel(Float32Array.from(samples), 0)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(context.destination)
    const at = Math.max(context.currentTime + 0.02, this.next)
    this.next = at + buffer.duration
    this.sources.add(source)
    return new Promise(resolve => {
      source.onended = () => {
        this.sources.delete(source)
        resolve()
      }
      source.start(at)
    })
  }

  get playing(): boolean {
    return this.sources.size > 0
  }

  /** Silence now and drop everything queued. */
  stop(): void {
    for (const source of this.sources) {
      try {
        source.stop()
      } catch {
        // Already ended.
      }
    }
    this.sources.clear()
    this.next = 0
  }

  async close(): Promise<void> {
    this.stop()
    const context = this.context
    this.context = undefined
    if (context && context.state !== 'closed') await context.close().catch(() => undefined)
  }
}
