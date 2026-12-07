import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { DeskError, type SourceRecord } from '@tnega/desk'
import { normalizePolicy } from '@tnega/desk-policy'
import type { SourceKind } from '@tnega/desk-sources'
import { HttpError, MAX_BODY_BYTES, errorMessage, readJsonBody, sendError, sendJson } from '@tnega/web-kit'

/**
 * The Desk's HTTP surface on a server.
 *
 * - `POST /hooks/<hookId>`: a Source's webhook. It is outside `/api/`, so no
 *   sign-in applies: the unguessable hook id picks the Source, and the
 *   Source checks the platform's signature with its own secret.
 * - `GET /api/desk`: the signed-in person's Desk and its Sources (no secrets).
 * - `POST /api/desk/sources`: add a Source; the answer carries its hook URL
 *   and secret, shown once.
 * - `PUT /api/desk/policy`: replace the Desk's Policy (`{ policy, expectedVersion? }`);
 *   a stale `expectedVersion` is a 409, so two editors do not undo each other.
 * - `GET /api/desk/works`: the Desk's Works with their stages.
 * - `GET /api/desk/works/<id>`: one Work, the request it came from, its Topics.
 * - `POST /api/desk/works/<id>/messages` (`{ text }`): tell the Work something;
 *   an ended Work (not a stopped one) resumes.
 * - `POST /api/desk/works/<id>/stop` (`{ reason? }`), `/retry`.
 * - `POST /api/desk/signals/<id>/reassess`: a Signal the Desk set aside goes to
 *   the coordinator again.
 * - `GET /api/desk/sources`, `PUT /api/desk/sources/<id>` (`{ enabled }`).
 * - `GET /api/desk/forecast?since=<ms>`: what the Desk would have taken on,
 *   with a summary per written rule; `POST /api/desk/forecast/<id>/review`
 *   (`{ right, note? }`) says whether it was right.
 */

export interface DeskRoutesConfig {
  /**
   * The Desk of the person who sent this request, made on first use; `undefined`
   * when the request has no Desk (signed out, or not a server). The composition
   * layer makes the Desk's Project and calls `ctx.desk.ensureDesk`.
   */
  deskFor(req: IncomingMessage): Promise<string | undefined>
  /**
   * Whether this request's sender has a Desk, without making one: the `desk`
   * feature of `GET /api/info`, so the app shows the Desk only to people who
   * can use it. Absent: everyone who reaches the routes.
   */
  available?(req: IncomingMessage): boolean
}

const HOOKS = '/hooks/'

async function readRaw(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > maxBytes) throw new HttpError(413, 'request body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function headers(req: IncomingMessage): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(req.headers)) out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value
  return out
}

/** A Source as the API shows it: its hook path, never its secret or the configuration keys its kind keeps private. */
export function publicSource(source: SourceRecord, hidden: readonly string[] = []): Record<string, unknown> {
  const config = Object.fromEntries(Object.entries(source.config).filter(([key]) => !hidden.includes(key)))
  return {
    id: source.id, kind: source.kind, name: source.name, config, enabled: source.enabled, createdAt: source.createdAt,
    ...(source.hookId ? { hookPath: `${HOOKS}${source.hookId}` } : {}),
  }
}

/**
 * A Source as the API shows it, given its kind on this server. A kind the
 * server no longer has (turned off in `TNEGA_DESK_SOURCES`) cannot say which
 * keys are credentials, so none of that Source's configuration is shown.
 */
export function shownSource(source: SourceRecord, kind: Pick<SourceKind, 'privateConfig'> | undefined): Record<string, unknown> {
  return kind ? publicSource(source, kind.privateConfig ?? []) : { ...publicSource(source), config: {} }
}

const WORKS = '/api/desk/works/'
const SIGNALS = '/api/desk/signals/'
const SOURCES = '/api/desk/sources/'
const FORECAST = '/api/desk/forecast/'

/** `<prefix><id>` or `<prefix><id>/<action>`; ids are opaque and never hold a slash. */
function pathParts(pathname: string, prefix: string): { id: string; action?: string } {
  const [id, action, ...rest] = pathname.slice(prefix.length).split('/')
  if (!id || rest.length > 0) throw new HttpError(404, 'not found')
  let decoded: string
  try {
    decoded = decodeURIComponent(id)
  } catch {
    throw new HttpError(404, 'not found')
  }
  // Postgres refuses a NUL in text; no id holds a control character.
  if ([...decoded].some(char => char.charCodeAt(0) < 0x20)) throw new HttpError(404, 'not found')
  return { id: decoded, ...(action ? { action } : {}) }
}

function optionalText(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new HttpError(400, `${name} must be a string`)
  return value.trim() || undefined
}

function status(error: unknown): number {
  if (error instanceof HttpError) return error.status
  if (error instanceof DeskError) {
    switch (error.code) {
      case 'DESK_INVALID': return 400
      case 'DESK_NOT_FOUND': return 404
      case 'DESK_CONFLICT': return 409
      case 'DESK_BUSY': return 503
      default: return 500
    }
  }
  return 500
}

export const deskRoutes = {
  name: 'desk-routes',
  inject: ['desk', 'webServer'],
  apply(ctx: Context, config: DeskRoutesConfig): void {
    const web = ctx.get('webServer')
    const desk = ctx.get('desk')
    const handle = (method: 'GET' | 'POST' | 'PUT', path: string, kind: 'exact' | 'prefix', run: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>): void => {
      ctx.fiber.effect(() => web.register({
        kind, method, path,
        // The Desk is found from who is signed in; a member reaches only their own.
        ...(path.startsWith('/api/') ? { scope: 'principal' as const } : {}),
        handler: async (req, res, url) => {
          try {
            await run(req, res, url)
          } catch (error) {
            if (!res.headersSent) sendError(res, status(error), errorMessage(error))
          }
        },
      }), `desk route ${method} ${path}`)
    }
    ctx.fiber.effect(() => web.registerFeature('desk', req => config.available?.(req) ?? true), 'desk feature')
    /** A Source for the API, with its kind's private configuration left out. */
    const shown = (source: SourceRecord) => shownSource(source, ctx.get('sources', false)?.kind(source.kind))
    const signedIn = async (req: IncomingMessage): Promise<string> => {
      const deskId = await config.deskFor(req)
      if (!deskId) throw new HttpError(404, 'no Desk for this account')
      return deskId
    }

    handle('POST', HOOKS, 'prefix', async (req, res, url) => {
      const hookId = url.pathname.slice(HOOKS.length)
      if (!/^[0-9a-f]{32}$/.test(hookId)) return sendError(res, 404, 'no such hook')
      const body = await readRaw(req)
      const answer = await desk.receiveWebhook(hookId, { headers: headers(req), body })
      res.writeHead(answer.status, { 'content-type': `${answer.contentType ?? 'text/plain'}; charset=utf-8` })
      res.end(answer.text)
    })
    handle('GET', '/api/desk', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      const [record, sources, policy] = await Promise.all([desk.desk(deskId), desk.sources(deskId), desk.policy(deskId)])
      if (!record) throw new HttpError(404, 'no Desk for this account')
      // The Source kinds this server has, so the screen offers only those.
      const kinds = (ctx.get('sources', false)?.kinds() ?? []).map(kind => ({ kind: kind.kind, title: kind.title, hookSecret: kind.webhooks ? kind.hookSecret ?? 'generated' : undefined }))
      sendJson(res, 200, { desk: record, sources: sources.map(shown), policy, kinds })
    })
    handle('POST', '/api/desk/sources', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      const body = await readJsonBody(req)
      if (typeof body.kind !== 'string') throw new HttpError(400, 'kind must be a string')
      if (body.secret !== undefined && typeof body.secret !== 'string') throw new HttpError(400, 'secret must be a string')
      const config = typeof body.config === 'object' && body.config !== null ? Object.fromEntries(Object.entries(body.config)) : {}
      const source = await desk.addSource(deskId, { kind: body.kind, config, ...(typeof body.secret === 'string' ? { secret: body.secret } : {}) })
      // A secret the Desk made is shown once, to set up the platform's webhook; one the person gave is never echoed.
      const made = source.hookSecret !== undefined && body.secret === undefined
      sendJson(res, 201, { source: shown(source), ...(made ? { hookSecret: source.hookSecret } : {}) })
    })
    handle('PUT', '/api/desk/policy', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      const body = await readJsonBody(req)
      const expected = body.expectedVersion
      if (expected !== undefined && !(typeof expected === 'number' && Number.isInteger(expected) && expected >= 0)) {
        throw new HttpError(400, 'expectedVersion must be a whole number')
      }
      let policy
      try {
        policy = normalizePolicy(body.policy)
      } catch (error) {
        throw new HttpError(400, errorMessage(error))
      }
      // Only the Desk's owner reaches it (principal scope), so the owner saved it.
      const record = await desk.desk(deskId)
      if (!record) throw new HttpError(404, 'no Desk for this account')
      const saved = await desk.savePolicy(deskId, policy, { by: record.owner, ...(expected !== undefined ? { expectedVersion: expected } : {}) })
      sendJson(res, 200, { policy: saved })
    })
    handle('GET', '/api/desk/works', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      sendJson(res, 200, { works: await desk.works(deskId) })
    })
    const owner = async (deskId: string): Promise<string> => {
      const record = await desk.desk(deskId)
      if (!record) throw new HttpError(404, 'no Desk for this account')
      return record.owner
    }
    handle('GET', WORKS, 'prefix', async (req, res, url) => {
      const deskId = await signedIn(req)
      const { id, action } = pathParts(url.pathname, WORKS)
      if (action) throw new HttpError(404, 'not found')
      const work = await desk.workDetail(deskId, id)
      if (!work) throw new HttpError(404, 'no such Work')
      sendJson(res, 200, { work })
    })
    handle('POST', WORKS, 'prefix', async (req, res, url) => {
      const deskId = await signedIn(req)
      const { id, action } = pathParts(url.pathname, WORKS)
      const body = await readJsonBody(req)
      const by = await owner(deskId)
      if (action === 'messages') {
        const text = optionalText(body, 'text')
        if (!text) throw new HttpError(400, 'text must not be empty')
        return sendJson(res, 200, { work: await desk.note(deskId, id, { from: 'person', by, text }) })
      }
      if (action === 'stop') {
        if (!await desk.work(deskId, id)) throw new HttpError(404, 'no such Work')
        const reason = optionalText(body, 'reason')
        return sendJson(res, 200, { work: await desk.stop(deskId, id, by, reason) })
      }
      if (action === 'retry') return sendJson(res, 200, { work: await desk.retry(deskId, id, by) })
      throw new HttpError(404, 'not found')
    })
    handle('POST', SIGNALS, 'prefix', async (req, res, url) => {
      const deskId = await signedIn(req)
      const { id, action } = pathParts(url.pathname, SIGNALS)
      if (action !== 'reassess') throw new HttpError(404, 'not found')
      await readJsonBody(req)
      const disposition = await desk.reassess(deskId, id, await owner(deskId))
      sendJson(res, 200, { ok: true, disposition })
    })
    handle('GET', '/api/desk/forecast', 'exact', async (req, res, url) => {
      const deskId = await signedIn(req)
      const since = url.searchParams.get('since')
      const sinceMs = since === null ? undefined : Number(since)
      if (sinceMs !== undefined && !Number.isFinite(sinceMs)) throw new HttpError(400, 'since must be a time in milliseconds')
      sendJson(res, 200, await desk.forecasts(deskId, sinceMs !== undefined ? { since: sinceMs } : {}))
    })
    handle('POST', FORECAST, 'prefix', async (req, res, url) => {
      const deskId = await signedIn(req)
      const { id, action } = pathParts(url.pathname, FORECAST)
      if (action !== 'review') throw new HttpError(404, 'not found')
      const body = await readJsonBody(req)
      if (typeof body.right !== 'boolean') throw new HttpError(400, 'right must be true or false')
      const note = optionalText(body, 'note')
      const decision = await desk.reviewForecast(deskId, id, { right: body.right, by: await owner(deskId), ...(note ? { note } : {}) })
      sendJson(res, 200, { decision })
    })
    handle('GET', '/api/desk/sources', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      sendJson(res, 200, { sources: (await desk.sources(deskId)).map(shown) })
    })
    handle('PUT', SOURCES, 'prefix', async (req, res, url) => {
      const deskId = await signedIn(req)
      const { id, action } = pathParts(url.pathname, SOURCES)
      if (action) throw new HttpError(404, 'not found')
      const body = await readJsonBody(req)
      if (typeof body.enabled !== 'boolean') throw new HttpError(400, 'enabled must be true or false')
      sendJson(res, 200, { source: shown(await desk.setSource(deskId, id, { enabled: body.enabled })) })
    })
  },
}

export const name = '@tnega/desk-routes'
