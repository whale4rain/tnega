import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    speech: Speech
  }
}

/**
 * Why a recognizer refused or failed. Consumers say these in their own words;
 * the error's message stays a diagnostic for logs.
 */
export type SpeechFailureCode =
  /** No credential: the person has to add a key (or pick a local recognizer) first. */
  | 'no-key'
  /** The key was refused. */
  | 'bad-key'
  /** The account has no balance left. */
  | 'no-balance'
  /** Too many recordings in flight; try again in a moment. */
  | 'busy'
  /** The recording is longer or larger than the recognizer takes. */
  | 'too-long'
  /** The bytes are not audio the recognizer reads. */
  | 'bad-audio'
  /** The recognizer is down or timed out. */
  | 'unavailable'

export class SpeechError extends Error {
  override name = 'SpeechError'

  constructor(
    message: string,
    readonly code: SpeechFailureCode,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/** What a recognizer takes, so a client can cut a long recording before it sends it. */
export interface SpeechLimits {
  /** Longest recording one call takes, in seconds. */
  maxSeconds: number
  /** Largest recording one call takes, in bytes. */
  maxBytes: number
  /** Audio types it reads, as MIME types. */
  formats: readonly string[]
}

/** Whether recognition can run now, and why not. */
export interface SpeechStatus {
  /** The provider's id, such as `deepseek`. */
  provider: string
  /** A person-facing name, such as "DeepSeek". */
  label: string
  ready: boolean
  /** Why it is not ready. */
  reason?: SpeechFailureCode
  limits: SpeechLimits
  /** Voices it can speak with, first is the default; empty when it only listens. */
  voices: readonly string[]
}

export interface SpeakRequest {
  /** Plain text to say; Markdown is read as words, not symbols. */
  text: string
  /** One of `SpeechStatus.voices`; the first by default. */
  voice?: string
  signal?: AbortSignal
}

/** Spoken audio as raw 16-bit little-endian mono PCM, streamed as it is made. */
export interface SpokenAudio {
  sampleRate: number
  chunks: AsyncIterable<Uint8Array>
}

export interface TranscribeRequest {
  /** One complete recording (16-bit PCM WAV or Ogg Opus), no longer than `limits`. */
  audio: Uint8Array
  /** Its MIME type, such as `audio/wav`. */
  type: string
  signal?: AbortSignal
}

export interface Transcript {
  text: string
  /** The audio's length as the recognizer measured it. */
  durationMs?: number
}

/**
 * Speech to text, and text to speech for voice mode: the Service
 * Definition that owns `ctx.speech`.
 *
 * The contract, after DeepSeek Harness's `speech-to-text`:
 *
 * - **Complete recordings only.** A call takes one finished recording and
 *   returns its text. Streaming recognition is not part of the seam.
 * - **Speaking streams.** `speak` hands back PCM as it is made, so playback
 *   starts before the whole sentence is synthesised.
 * - **Audio is transient.** A recording is never written to a Session or an
 *   attachment; only text the person later sends becomes history.
 * - **Refuse, never fall back.** A failure rejects with a {@link SpeechError};
 *   no Provider sends audio somewhere the composition layer did not pick.
 *
 * This package registers nothing. A Provider subclasses {@link Speech} and is
 * mounted as a plugin by the composition layer.
 */
export abstract class Speech extends Service {
  constructor(ctx: Context) {
    super(ctx, 'speech')
  }

  /** Whether a recording sent now would be recognised. Cheap: no network call. */
  abstract status(): Promise<SpeechStatus>

  /**
   * Turn one recording into text.
   *
   * @throws SpeechError when the recognizer refuses or fails.
   */
  abstract transcribe(request: TranscribeRequest): Promise<Transcript>

  /**
   * Say `text` aloud. The returned stream rejects mid-way if synthesis fails.
   *
   * @throws SpeechError when the provider cannot speak (`unavailable` for one that only listens).
   */
  abstract speak(request: SpeakRequest): Promise<SpokenAudio>
}

export default Speech
