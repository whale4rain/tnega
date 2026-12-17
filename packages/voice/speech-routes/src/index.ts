import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { SpeechError, type SpeechFailureCode } from '@tnega/speech'
import { HttpError, errorMessage, readJsonBody, sendError, sendJson } from '@tnega/web-kit'

/** Frames of `POST /api/speech/transcribe` when it fails: the seam's code, for the client's own words. */
export interface SpeechErrorBody {
  error: string
  code: SpeechFailureCode
}

/** HTTP status for each refusal: a missing key is the person's to fix, a busy service is worth a retry. */
const STATUS: Record<SpeechFailureCode, number> = {
  'no-key': 409,
  'bad-key': 409,
  'no-balance': 402,
  busy: 429,
  'too-long': 413,
  'bad-audio': 400,
  unavailable: 503,
}

/** Read a raw request body up to `limit` bytes. */
async function readBytes(req: IncomingMessage, limit: number): Promise<Uint8Array> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, 'recording too large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > limit) throw new HttpError(413, 'recording too large')
    chunks.push(buffer)
  }
  return new Uint8Array(Buffer.concat(chunks))
}

/**
 * Dictation endpoints over `ctx.speech`, whichever recognizer the
 * composition layer mounted:
 *
 * - `GET /api/speech`: the recognizer's status and limits.
 * - `POST /api/speech/transcribe`: the body is one recording (`content-type`
 *   `audio/wav` or `audio/ogg`); the answer is `{ text, durationMs }`.
 * - `POST /api/speech/speak`: `{ text, voice? }`; the answer streams raw
 *   16-bit mono PCM (`audio/pcm`, rate in `x-sample-rate`) as it is made.
 *
 * Announces the `speech` feature (`GET /api/info`). Audio is held only for the
 * call: nothing is written to a Session or to disk.
 */
export const speechRoutes = {
  name: 'speech-routes',
  inject: ['webServer', 'speech'],
  apply(ctx: Context): void {
    ctx.fiber.effect(() => ctx.webServer.registerFeature('speech', () => true))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/speech',
      handler: async (_req, res) => {
        sendJson(res, 200, await ctx.speech.status())
      },
    }))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/speech/transcribe',
      handler: async (req, res) => {
        const status = await ctx.speech.status()
        const type = String(req.headers['content-type'] ?? '')
        const controller = new AbortController()
        res.on('close', () => { if (!res.writableEnded) controller.abort() })
        try {
          const audio = await readBytes(req, status.limits.maxBytes)
          const transcript = await ctx.speech.transcribe({ audio, type, signal: controller.signal })
          sendJson(res, 200, transcript)
        } catch (error) {
          if (!controller.signal.aborted) refuse(res, error)
        }
      },
    }))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/speech/speak',
      handler: async (req, res) => {
        const controller = new AbortController()
        res.on('close', () => { if (!res.writableEnded) controller.abort() })
        try {
          const body = await readJsonBody(req)
          const text = typeof body.text === 'string' ? body.text : ''
          if (!text.trim()) throw new HttpError(400, 'text is required')
          const voice = typeof body.voice === 'string' ? body.voice : undefined
          const audio = await ctx.speech.speak({ text, ...(voice ? { voice } : {}), signal: controller.signal })
          res.writeHead(200, { 'content-type': 'audio/pcm', 'x-sample-rate': String(audio.sampleRate), 'cache-control': 'no-store' })
          for await (const chunk of audio.chunks) {
            if (res.destroyed) break
            if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve))
          }
          res.end()
        } catch (error) {
          if (!controller.signal.aborted) refuse(res, error)
          else if (!res.writableEnded) res.end()
        }
      },
    }))
  },
}

/** A refusal in the seam's words, or a plain error; a stream already begun is cut instead. */
function refuse(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.destroy()
    return
  }
  if (error instanceof SpeechError) {
    const body: SpeechErrorBody = { error: error.message, code: error.code }
    sendJson(res, STATUS[error.code], body)
    return
  }
  sendError(res, error instanceof HttpError ? error.status : 500, errorMessage(error))
}
