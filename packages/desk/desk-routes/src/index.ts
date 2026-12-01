import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { DeskError, type SourceRecord } from '@tnega/desk'
import { normalizePolicy } from '@tnega/desk-policy'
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
 */

export interface DeskRoutesConfig {
  /**
   * The Desk of the person who sent this request, made on first use; `undefined`
   * when the request has no Desk (signed out, or not a server). The composition
   * layer makes the Desk's Project and calls `ctx.desk.ensureDesk`.
   */
  deskFor(req: IncomingMessage): Promise<string | undefined>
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

/** A Source as the API shows it: its hook path, never its secret. */
export function publicSource(source: SourceRecord): Record<string, unknown> {
  return {
    id: source.id, kind: source.kind, name: source.name, config: source.config, enabled: source.enabled, createdAt: source.createdAt,
    ...(source.hookId ? { hookPath: `${HOOKS}${source.hookId}` } : {}),
  }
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
      res.writeHead(answer.status, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(answer.text)
    })
    handle('GET', '/api/desk', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      const [record, sources, policy] = await Promise.all([desk.desk(deskId), desk.sources(deskId), desk.policy(deskId)])
      sendJson(res, 200, { desk: record, sources: sources.map(publicSource), policy })
    })
    handle('POST', '/api/desk/sources', 'exact', async (req, res) => {
      const deskId = await signedIn(req)
      const body = await readJsonBody(req)
      if (typeof body.kind !== 'string') throw new HttpError(400, 'kind must be a string')
      const source = await desk.addSource(deskId, { kind: body.kind, config: typeof body.config === 'object' && body.config !== null ? Object.fromEntries(Object.entries(body.config)) : {} })
      // The secret is shown once, to set up the platform's webhook.
      sendJson(res, 201, { source: publicSource(source), ...(source.hookSecret ? { hookSecret: source.hookSecret } : {}) })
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
  },
}

export const name = '@tnega/desk-routes'
