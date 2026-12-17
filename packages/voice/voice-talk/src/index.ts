import type { LLMAdapter } from '@tnega/agent'
import type { Context } from '@tnega/core'
import { deriveSurfaceMessages, type SessionEvent } from '@tnega/session'
import { SessionNotFoundError, isSessionId } from '@tnega/session-store'
import { errorMessage, HttpError, readJsonBody, sendError, workspaceParam, writeSse } from '@tnega/web-kit'
import { HAND_OFF_TOOL, parseVoiceTurns, voiceRequest } from './prompt.js'

export * from './prompt.js'

/** What a spoken turn asks the host for: the fast model that talks. */
export interface VoiceTalkModelRequest {
  workspace: string
  session?: string
}

export interface VoiceTalkConfig {
  /** The talker's adapter; the composition layer picks a fast route (Flash, thinking off). */
  resolveAdapter: (request: VoiceTalkModelRequest) => Promise<LLMAdapter>
}

/** Frames of `POST /api/voice/turn`. */
export type VoiceTalkEvent =
  | { type: 'voice/delta'; text: string }
  | { type: 'voice/handoff'; task: string }
  | { type: 'voice/done' }
  | { type: 'voice/error'; message: string }

/** Spoken replies are short; this leaves room for a hand-off's task. */
const VOICE_MAX_TOKENS = 800

/**
 * The talker of voice mode: a fast model that answers out loud, and hands real
 * work to the session's own agent with `hand_off`. Like the side chat, nothing
 * is written to any session here: the client holds the spoken turns, and a
 * hand-off becomes an ordinary message the client sends to the session.
 */
export const voiceTalkRoutes = {
  name: 'voice-talk',
  inject: ['webServer', 'sessionStore'],
  apply(ctx: Context, config: VoiceTalkConfig): void {
    ctx.fiber.effect(() => ctx.webServer.registerFeature('voice', () => true))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/voice/turn',
      handler: async (req, res, url) => {
        const workspace = workspaceParam(url)
        if (!workspace) return sendError(res, 400, 'workspace query parameter is required')
        let body: Record<string, unknown>
        try {
          body = await readJsonBody(req)
        } catch (error) {
          return sendError(res, error instanceof HttpError ? error.status : 400, errorMessage(error))
        }
        const report = body.report === true
        const turns = parseVoiceTurns(body.turns, report)
        if (typeof turns === 'string') return sendError(res, 400, turns)
        const session = typeof body.session === 'string' && body.session ? body.session : undefined
        if (session !== undefined && !isSessionId(session)) return sendError(res, 400, 'invalid session id')
        if (report && !session) return sendError(res, 400, 'a report needs a session')

        let about: { title?: string; messages: ReturnType<typeof deriveSurfaceMessages> } | undefined
        let adapter: LLMAdapter
        try {
          if (session) {
            const events: SessionEvent[] = []
            for await (const event of ctx.sessionStore.read(workspace, session)) events.push(event)
            const summary = await ctx.sessionStore.summary(workspace, session)
            about = { ...(summary.title ? { title: summary.title } : {}), messages: deriveSurfaceMessages(events) }
          }
          adapter = await config.resolveAdapter({ workspace, ...(session ? { session } : {}) })
        } catch (error) {
          if (error instanceof SessionNotFoundError) return sendError(res, 404, 'session not found')
          return sendError(res, error instanceof HttpError ? error.status : 400, errorMessage(error))
        }

        const controller = new AbortController()
        res.on('close', () => { if (!res.writableEnded) controller.abort() })
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
        const send = (event: VoiceTalkEvent) => { if (!res.destroyed) writeSse(res, event) }
        const messages = voiceRequest(turns, { ...(about ? { session: about } : {}), running: body.running === true, report })
        // A report only speaks; it never hands work off again.
        const tools = report ? [] : [HAND_OFF_TOOL]
        const options = { maxTokens: VOICE_MAX_TOKENS, reasoning: 'off' as const, signal: controller.signal }
        const handOff = (args: unknown) => {
          const task: unknown = args && typeof args === 'object' ? Reflect.get(args, 'task') : undefined
          if (typeof task === 'string' && task.trim()) send({ type: 'voice/handoff', task: task.trim() })
        }
        try {
          if (adapter.stream) {
            for await (const event of adapter.stream(messages, tools, options)) {
              if (event.type === 'message_delta' && event.delta) send({ type: 'voice/delta', text: event.delta })
              else if (event.type === 'toolcall_end' && event.name === 'hand_off') handOff(event.arguments)
            }
          } else {
            const completion = await adapter.complete(messages, tools, options)
            if (completion.content) send({ type: 'voice/delta', text: completion.content })
            for (const call of completion.toolCalls ?? []) if (call.name === 'hand_off') handOff(call.arguments)
          }
          send({ type: 'voice/done' })
        } catch (error) {
          if (!controller.signal.aborted) send({ type: 'voice/error', message: errorMessage(error) })
        } finally {
          res.end()
        }
      },
    }))
  },
}
