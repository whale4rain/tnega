import type { IncomingMessage } from 'node:http'
import type { Context } from '@tnega/core'
import { SpeechError, type SpeechFailureCode } from '@tnega/speech'
import { HttpError, errorMessage, sendError, sendJson } from '@tnega/web-kit'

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
          if (controller.signal.aborted || res.headersSent) return
          if (error instanceof SpeechError) {
            const body: SpeechErrorBody = { error: error.message, code: error.code }
            sendJson(res, STATUS[error.code], body)
            return
          }
          sendError(res, error instanceof HttpError ? error.status : 500, errorMessage(error))
        }
      },
    }))
  },
}
