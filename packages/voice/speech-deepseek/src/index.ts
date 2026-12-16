import type { Context } from '@tnega/core'
import { Speech, SpeechError, type SpeechFailureCode, type SpeechLimits, type SpeechStatus, type TranscribeRequest, type Transcript } from '@tnega/speech'

/**
 * Speech recognition on DeepSeek's speech-to-text API
 * (https://api-docs.deepseek.com/guides/asr/): one synchronous multipart call
 * per recording, with the same bearer key as the chat API.
 */
export interface SpeechDeepSeekConfig {
  /**
   * The DeepSeek key, read on every call so a key saved in Settings applies at
   * once. Undefined means none is configured.
   */
  apiKey: () => string | undefined | Promise<string | undefined>
  /** API origin, for tests. */
  baseUrl?: string
  fetch?: typeof globalThis.fetch
}

const DEFAULT_BASE_URL = 'https://api.deepseek.com'

/** The documented limits: 120 s and 8 MiB a call, 16-bit PCM WAV or Ogg Opus. */
export const DEEPSEEK_SPEECH_LIMITS: SpeechLimits = {
  maxSeconds: 120,
  maxBytes: 8 * 1024 * 1024,
  formats: ['audio/wav', 'audio/ogg'],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The documented status codes, in the seam's words. */
function failureCode(status: number): SpeechFailureCode {
  if (status === 401 || status === 403) return 'bad-key'
  if (status === 402) return 'no-balance'
  if (status === 429) return 'busy'
  if (status === 413) return 'too-long'
  if (status === 400) return 'bad-audio'
  return 'unavailable'
}

export class DeepSeekSpeech extends Speech {
  constructor(ctx: Context, private readonly config: SpeechDeepSeekConfig) {
    super(ctx)
  }

  override async status(): Promise<SpeechStatus> {
    const key = await this.config.apiKey()
    return {
      provider: 'deepseek',
      label: 'DeepSeek',
      ready: Boolean(key),
      ...(key ? {} : { reason: 'no-key' as const }),
      limits: DEEPSEEK_SPEECH_LIMITS,
    }
  }

  override async transcribe(request: TranscribeRequest): Promise<Transcript> {
    const key = await this.config.apiKey()
    if (!key) throw new SpeechError('speech recognition needs a DeepSeek API key', 'no-key')
    if (request.audio.byteLength === 0) throw new SpeechError('the recording is empty', 'bad-audio')
    if (request.audio.byteLength > DEEPSEEK_SPEECH_LIMITS.maxBytes) throw new SpeechError('the recording is larger than 8 MiB', 'too-long')
    const type = request.type.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!DEEPSEEK_SPEECH_LIMITS.formats.includes(type)) throw new SpeechError(`DeepSeek does not read ${type || 'this audio type'}`, 'bad-audio')

    const form = new FormData()
    // A copy into a fresh ArrayBuffer: a Blob part cannot be a view of a shared buffer.
    form.append('file', new Blob([new Uint8Array(request.audio)], { type }), type === 'audio/ogg' ? 'speech.ogg' : 'speech.wav')
    let response: Response
    try {
      response = await (this.config.fetch ?? fetch)(`${this.config.baseUrl ?? DEFAULT_BASE_URL}/v1/tools/asr`, {
        method: 'POST',
        redirect: 'error',
        headers: { authorization: `Bearer ${key}` },
        body: form,
        ...(request.signal ? { signal: request.signal } : {}),
      })
    } catch (error) {
      if (request.signal?.aborted) throw error
      throw new SpeechError(`could not reach DeepSeek speech recognition: ${error instanceof Error ? error.message : String(error)}`, 'unavailable', { cause: error })
    }
    const payload: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const detail = isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === 'string' ? `: ${payload.error.message}` : ''
      throw new SpeechError(`DeepSeek speech recognition failed (HTTP ${response.status})${detail}`, failureCode(response.status))
    }
    if (!isRecord(payload) || typeof payload.text !== 'string') {
      throw new SpeechError('DeepSeek speech recognition returned an invalid response', 'unavailable')
    }
    return {
      text: payload.text.trim(),
      ...(typeof payload.duration_ms === 'number' ? { durationMs: payload.duration_ms } : {}),
    }
  }
}

/** The DeepSeek Provider of `ctx.speech`. */
export const speechDeepSeek = {
  name: 'speech-deepseek',
  apply(ctx: Context, config: SpeechDeepSeekConfig): void {
    new DeepSeekSpeech(ctx, config)
  },
}
