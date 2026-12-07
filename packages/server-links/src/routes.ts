import type { IncomingMessage, ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Context } from '@tnega/core'
import { resolveTnegaHome } from '@tnega/home'
import { errorMessage, isLoopbackAddress, readJsonBody, sendError, sendJson, type HttpMethod } from '@tnega/web-kit'
import { LinkError, publicLink, serverOrigin, ServerLinkStore, type ServerLink } from './store.js'

export interface ServerLinksConfig {
  /** Where the links and their tokens are kept; default `<tnega home>/servers.json`. */
  file?: string
  /** Defaults to the global `fetch`; tests and the desktop app may pass their own. */
  fetch?: typeof fetch
  /** The device name a server lists for this computer; default `tnega on <hostname>`. */
  deviceName?: string
  /** How long a request waits for a linked server to answer before it counts as away. */
  connectTimeoutMs?: number
}

/** Where a forwarded request goes: `/api/remote/<link id>/api/…` → `<server>/api/…`. */
export const REMOTE_PREFIX = '/api/remote/'
/** Response header saying why a forwarded request failed here rather than on the server. */
export const REMOTE_STATE_HEADER = 'x-tnega-remote'

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
/** Headers a forwarded request keeps; cookies and the host's own never cross. */
const FORWARDED_REQUEST_HEADERS = ['accept', 'content-type', 'x-tnega-client', 'x-tnega-protocol', 'last-event-id']
/** Headers a forwarded answer keeps; a server's cookie must not land on this host's origin. */
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'content-length', 'cache-control', 'content-disposition', 'content-security-policy', 'x-content-type-options', 'last-modified', 'etag', 'retry-after']
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const


/** A link with its token (and, signing out, who signed in) dropped. */
function withoutToken(link: ServerLink, forgetLogin: boolean): ServerLink {
  const next: ServerLink = { ...link }
  delete next.token
  if (forgetLogin) delete next.login
  return next
}

function field(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  return typeof value === 'string' ? value : undefined
}

function required(body: Record<string, unknown>, key: string): string {
  const value = field(body, key)?.trim()
  if (!value) throw new LinkError(400, `${key} is required`)
  return value
}

/**
 * Linked servers on this computer's host: their sessions show next to this
 * computer's own in one list.
 *
 * - `GET /api/servers` lists them (never the tokens); `POST` links one after
 *   its `/api/info` answers as tnega; `DELETE ?id=` unlinks it and signs out.
 * - `POST /api/servers/sign-in` and `/sign-out` sign this computer in to one,
 *   keeping a client device token in the links file.
 * - `/api/remote/<id>/api/…` forwards to that server with the token, streams
 *   included. A server that does not answer is `502` with
 *   `x-tnega-remote: unreachable`; one that wants a sign-in is `401` with
 *   `x-tnega-remote: signed-out` (a refused token is forgotten).
 *
 * Only requests from this computer (loopback) reach these routes, since they
 * act as the person on every linked server. Mounted only on a host nobody
 * signs in to; a server does not link other servers.
 */
export const serverLinks = {
  name: 'server-links',
  inject: ['webServer'],
  apply(ctx: Context, config: ServerLinksConfig = {}): void {
    const web = ctx.webServer
    const store = new ServerLinkStore(config.file ?? join(resolveTnegaHome(), 'servers.json'))
    const doFetch = (input: string, init: RequestInit): Promise<Response> => (config.fetch ?? globalThis.fetch)(input, init)
    const deviceName = config.deviceName ?? `tnega on ${hostname()}`
    const connectTimeoutMs = config.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS

    const linkOf = (id: string | undefined): ServerLink => {
      const link = id ? store.get(id) : undefined
      if (!link) throw new LinkError(404, 'No such server')
      return link
    }

    /** One JSON call to a linked server, as this computer; no redirects, a bounded wait. */
    const ask = async (url: string, init: { method?: string; body?: unknown; token?: string } = {}): Promise<Response> => {
      try {
        return await doFetch(url, {
          method: init.method ?? 'GET',
          headers: {
            'x-tnega-client': '1',
            ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(connectTimeoutMs),
        })
      } catch (error) {
        throw new LinkError(502, `Could not reach ${new URL(url).origin}: ${errorMessage(error)}`)
      }
    }

    const handle = (method: Exclude<HttpMethod, '*'>, path: string, run: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>): void => {
      ctx.fiber.effect(() => web.register({
        kind: 'exact',
        method,
        path,
        handler: async (req, res, url) => {
          if (!isLoopbackAddress(req.socket.remoteAddress)) {
            sendError(res, 403, 'linked servers are only reachable from this computer')
            return
          }
          try {
            await run(req, res, url)
          } catch (error) {
            if (error instanceof LinkError) {
              sendError(res, error.status, error.message)
              return
            }
            throw error
          }
        },
      }), `server-links ${method} ${path}`)
    }

    handle('GET', '/api/servers', async (_req, res) => {
      sendJson(res, 200, { servers: store.list().map(publicLink) })
    })

    handle('POST', '/api/servers', async (req, res) => {
      const body = await readJsonBody(req, 16 * 1024)
      const origin = serverOrigin(required(body, 'url'))
      const response = await ask(`${origin}/api/info`)
      if (response.status === 404) throw new LinkError(400, `${origin} is not a tnega server, or its version is too old to link`)
      if (!response.ok) throw new LinkError(502, `${origin} answered ${response.status}`)
      const info: unknown = await response.json().catch(() => undefined)
      if (!info || typeof info !== 'object' || Reflect.get(info, 'name') !== 'tnega') throw new LinkError(400, `${origin} is not a tnega server`)
      const features: unknown = Reflect.get(info, 'features')
      const signIn = Boolean(features && typeof features === 'object' && Reflect.get(features, 'signIn') === true)
      const link = store.add(origin, field(body, 'label') ?? '', signIn)
      sendJson(res, 200, { server: publicLink(link) })
    })

    handle('DELETE', '/api/servers', async (_req, res, url) => {
      const link = linkOf(url.searchParams.get('id') ?? undefined)
      // Best effort: the server forgets this computer's token too, when it can be reached.
      if (link.token) await ask(`${link.url}/api/auth/session`, { method: 'DELETE', token: link.token }).catch(() => undefined)
      store.remove(link.id)
      sendJson(res, 200, { servers: store.list().map(publicLink) })
    })

    handle('POST', '/api/servers/sign-in', async (req, res) => {
      const body = await readJsonBody(req, 16 * 1024)
      const link = linkOf(field(body, 'id'))
      const login = required(body, 'login')
      const password = field(body, 'password') ?? ''
      if (!password) throw new LinkError(400, 'password is required')
      const response = await ask(`${link.url}/api/auth/session`, { method: 'POST', body: { login, password, device: deviceName, token: true } })
      const answer: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const message: unknown = answer && typeof answer === 'object' ? Reflect.get(answer, 'error') : undefined
        throw new LinkError(response.status === 401 || response.status === 429 ? response.status : 502, typeof message === 'string' && message ? message : `${link.label} answered ${response.status}`)
      }
      const token: unknown = answer && typeof answer === 'object' ? Reflect.get(answer, 'token') : undefined
      if (typeof token !== 'string' || !token) throw new LinkError(502, `${link.label} did not hand out a token; update the server`)
      const account: unknown = answer && typeof answer === 'object' ? Reflect.get(answer, 'account') : undefined
      const signedInAs: unknown = account && typeof account === 'object' ? Reflect.get(account, 'login') : undefined
      const updated = store.update(link.id, current => ({ ...current, token, login: typeof signedInAs === 'string' ? signedInAs : login }))
      if (!updated) throw new LinkError(404, 'No such server')
      sendJson(res, 200, { server: publicLink(updated) })
    })

    handle('POST', '/api/servers/sign-out', async (req, res) => {
      const body = await readJsonBody(req, 16 * 1024)
      const link = linkOf(field(body, 'id'))
      if (link.token) await ask(`${link.url}/api/auth/session`, { method: 'DELETE', token: link.token }).catch(() => undefined)
      const updated = store.update(link.id, current => withoutToken(current, true))
      if (!updated) throw new LinkError(404, 'No such server')
      sendJson(res, 200, { server: publicLink(updated) })
    })

    for (const method of METHODS) {
      ctx.fiber.effect(() => web.register({
        kind: 'prefix',
        method,
        path: REMOTE_PREFIX,
        handler: (req, res, url) => forward(req, res, url),
      }), `server-links forward ${method}`)
    }

    const refuse = (res: ServerResponse, status: number, state: string, message: string): void => {
      res.setHeader(REMOTE_STATE_HEADER, state)
      sendError(res, status, message)
    }

    /** Forget the token a refused request used; a newer one (signed in meanwhile) stays. */
    const forgetToken = (id: string, token: string): void => {
      store.update(id, current => current.token === token ? withoutToken(current, false) : current)
    }

    /** Remember the person's workspaces there, so its groups stay in the list while it is away. */
    const rememberWorkspaces = (id: string, text: string): void => {
      try {
        const value: unknown = JSON.parse(text)
        const listed: unknown = value && typeof value === 'object' ? Reflect.get(value, 'workspaces') : undefined
        const fallback: unknown = value && typeof value === 'object' ? Reflect.get(value, 'defaultWorkspace') : undefined
        if (!Array.isArray(listed)) return
        const workspaces = listed.filter((item): item is string => typeof item === 'string')
        store.update(id, current => ({ ...current, workspaces, ...(typeof fallback === 'string' && fallback ? { defaultWorkspace: fallback } : {}) }))
      } catch {
        // Not JSON: nothing to remember.
      }
    }

    /**
     * Pipe one request to the server and its answer back. Node's own client,
     * not fetch: a run's stream may stay quiet for minutes (fetch would cut it
     * after five), and `pipe` holds the server back while the page is slow.
     * The wait that counts as "away" covers reaching the server and, once the
     * request is fully sent, its first answer; not the upload itself.
     */
    function forward(req: IncomingMessage, res: ServerResponse, url: URL): void {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        sendError(res, 403, 'linked servers are only reachable from this computer')
        return
      }
      const rest = url.pathname.slice(REMOTE_PREFIX.length)
      const slash = rest.indexOf('/')
      const id = slash > 0 ? decodeURIComponent(rest.slice(0, slash)) : ''
      const path = slash > 0 ? rest.slice(slash) : ''
      let link: ServerLink | undefined
      try {
        link = id ? store.get(id) : undefined
      } catch (error) {
        sendError(res, 500, `Could not read the linked servers: ${errorMessage(error)}`)
        return
      }
      if (!link) {
        sendError(res, 404, 'No such server')
        return
      }
      // Only the server's API: never its pages, which would run on this host's origin, and never
      // its sign-in routes, where this computer's token could mint others or be signed out.
      if (!path.startsWith('/api/') || path.startsWith('/api/auth/') || path.split('/').includes('..')) {
        sendError(res, 404, 'not found')
        return
      }
      const label = link.label
      const token = link.token
      if (link.signIn && !token) {
        refuse(res, 401, 'signed-out', `Sign in to ${label}`)
        return
      }
      const headers: Record<string, string> = {}
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = req.headers[name]
        if (typeof value === 'string') headers[name] = value
      }
      const length = req.headers['content-length']
      if (typeof length === 'string') headers['content-length'] = length
      if (token) headers.authorization = `Bearer ${token}`
      const target = new URL(`${link.url}${path}${url.search}`)
      const method = (req.method ?? 'GET').toUpperCase()
      const send = target.protocol === 'https:' ? httpsRequest : httpRequest
      const upstream = send(target, { method, headers })
      let answered = false
      let waiting: NodeJS.Timeout | undefined
      const wait = (): void => {
        clearTimeout(waiting)
        waiting = setTimeout(() => upstream.destroy(new Error('timed out')), connectTimeoutMs)
      }
      // Reaching the server counts; then the upload runs untimed; then its first answer counts again.
      wait()
      upstream.once('socket', socket => {
        const connected = (): void => clearTimeout(waiting)
        if (socket.connecting) socket.once('connect', connected)
        else connected()
      })
      upstream.once('finish', () => { if (!answered) wait() })
      upstream.on('error', error => {
        clearTimeout(waiting)
        if (answered || res.headersSent) {
          res.destroy()
          return
        }
        if (!res.destroyed) refuse(res, 502, 'unreachable', `Can't reach ${label}: ${errorMessage(error)}`)
      })
      // The page went away (a stream closed, a request cancelled): stop asking the server.
      res.once('close', () => {
        clearTimeout(waiting)
        if (!res.writableFinished) upstream.destroy()
      })
      upstream.on('response', response => {
        answered = true
        clearTimeout(waiting)
        const status = response.statusCode ?? 502
        if (status >= 300 && status < 400) {
          response.resume()
          refuse(res, 502, 'unreachable', `${label} sent the request elsewhere; link that address instead`)
          return
        }
        if (status === 401 && token) {
          // The server no longer takes this token (revoked, expired): forget it so the list asks again.
          response.resume()
          forgetToken(id, token)
          refuse(res, 401, 'signed-out', `Sign in to ${label} again`)
          return
        }
        const out: Record<string, string> = {}
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = response.headers[name]
          if (typeof value === 'string') out[name] = value
        }
        if (method === 'GET' && path === '/api/workspaces' && status === 200) {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            rememberWorkspaces(id, text)
            res.writeHead(status, out)
            res.end(text)
          })
          response.on('error', () => res.destroy())
          return
        }
        res.writeHead(status, out)
        // Streams (a run's events) flush each piece as it arrives.
        res.flushHeaders()
        response.pipe(res)
        response.on('error', () => res.destroy())
      })
      if (method === 'GET' || method === 'HEAD') upstream.end()
      else req.pipe(upstream)
    }
  },
}
