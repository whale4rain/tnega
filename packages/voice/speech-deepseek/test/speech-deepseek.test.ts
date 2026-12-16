import { describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { SpeechError, type Speech } from '@tnega/speech'
import { speechDeepSeek, type SpeechDeepSeekConfig } from '../src/index.js'

interface Sent { url: string; auth: string | null; file: File | null }

async function mount(config: Partial<SpeechDeepSeekConfig> & { reply?: () => Response } = {}): Promise<{ speech: Speech; sent: Sent[] }> {
  const sent: Sent[] = []
  const fake: typeof fetch = async (input, init) => {
    const body = init?.body
    const file = body instanceof FormData ? body.get('file') : null
    sent.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), file: file instanceof File ? file : null })
    return config.reply?.() ?? Response.json({ request_id: 'r', text: ' Hello there. ', duration_ms: 1200 })
  }
  const ctx = new Context()
  await ctx.plugin(speechDeepSeek, { apiKey: config.apiKey ?? (() => 'sk-test'), fetch: fake, baseUrl: 'https://deepseek.test' })
  return { speech: ctx.get('speech'), sent }
}

const wav = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])

describe('DeepSeek speech provider', () => {
  it('posts the recording as multipart with the key and returns trimmed text', async () => {
    const { speech, sent } = await mount()
    const transcript = await speech.transcribe({ audio: wav, type: 'audio/wav' })
    expect(transcript).toEqual({ text: 'Hello there.', durationMs: 1200 })
    expect(sent[0]?.url).toBe('https://deepseek.test/v1/tools/asr')
    expect(sent[0]?.auth).toBe('Bearer sk-test')
    expect(sent[0]?.file?.name).toBe('speech.wav')
    expect(new Uint8Array(await sent[0]!.file!.arrayBuffer())).toEqual(wav)
  })

  it('is not ready and refuses without a key, before any network call', async () => {
    const { speech, sent } = await mount({ apiKey: () => undefined })
    expect(await speech.status()).toMatchObject({ provider: 'deepseek', ready: false, reason: 'no-key', limits: { maxSeconds: 120 } })
    await expect(speech.transcribe({ audio: wav, type: 'audio/wav' })).rejects.toMatchObject({ code: 'no-key' })
    expect(sent).toHaveLength(0)
  })

  it('reads the key on every call, so a key saved later works', async () => {
    const saved: { key?: string } = {}
    const { speech } = await mount({ apiKey: () => saved.key })
    expect((await speech.status()).ready).toBe(false)
    saved.key = 'sk-later'
    expect((await speech.status()).ready).toBe(true)
  })

  it('refuses audio types and sizes DeepSeek does not take', async () => {
    const { speech, sent } = await mount()
    await expect(speech.transcribe({ audio: wav, type: 'audio/webm' })).rejects.toMatchObject({ code: 'bad-audio' })
    await expect(speech.transcribe({ audio: new Uint8Array(), type: 'audio/wav' })).rejects.toMatchObject({ code: 'bad-audio' })
    await expect(speech.transcribe({ audio: new Uint8Array(8 * 1024 * 1024 + 1), type: 'audio/wav' })).rejects.toMatchObject({ code: 'too-long' })
    expect(sent).toHaveLength(0)
  })

  it('maps documented HTTP failures to failure codes', async () => {
    for (const [status, code] of [[401, 'bad-key'], [402, 'no-balance'], [429, 'busy'], [400, 'bad-audio'], [503, 'unavailable'], [504, 'unavailable']] as const) {
      const { speech } = await mount({ reply: () => Response.json({ error: { message: 'nope' } }, { status }) })
      const failure = await speech.transcribe({ audio: wav, type: 'audio/wav' }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(SpeechError)
      expect(failure).toMatchObject({ code })
    }
  })

  it('treats a success without text as a provider fault', async () => {
    const { speech } = await mount({ reply: () => Response.json({ ok: true }) })
    await expect(speech.transcribe({ audio: wav, type: 'audio/ogg' })).rejects.toMatchObject({ code: 'unavailable' })
  })
})
