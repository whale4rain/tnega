import { Agent, request as httpsRequest } from 'node:https'
import { pipeline } from 'node:stream'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { encodePrincipal, isPublicRoute, PRINCIPAL_HEADER, requestToken, type AccountService, type Principal } from '@tnega/accounts'
import { MISDIRECTED, OWNER_HEADER, ownerKey, placeKey, servingNodes } from '@tnega/gateway-routing'
import type { LeaseService, NodeInfo } from '@tnega/leases'
import { clientTlsOptions, type NodeTls } from '@tnega/mtls'
import { sendError } from '@tnega/web-kit'

/**
 * `@tnega/gateway`: the public edge of a server whose work runs on agent
 * nodes (v2 gateway design §2.1, §2.4). It checks the caller's token, finds
 * the node that owns the request's workspace (or places it), and forwards
 * the request over the private network with the person in
 * `x-tnega-principal`. It answers nothing from its own data, runs no agent
 * and holds no key but its own certificate; its database login only reads
 * who holds which key and the token tables.
 *
 * - **At the edge:** an API request that is not public needs a valid client
 *   token, or is refused here (401; a daemon token, 403).
 * - **Needs no owner:** any serving node, picked at random.
 * - **Needs an owner:** the node holding the key; nobody holding it, the node
 *   rendezvous hashing picks, which claims it before it serves. A node that
 *   does not own the key answers 421 naming the owner, and the gateway asks
 *   that one, once.
 *
 * Bodies are read whole before forwarding, so a 421 can be retried (64 KiB
 * for someone not signed in, 64 MiB otherwise).
 * WebSocket upgrades (daemons) and repairing a cut SSE stream are the next
 * step (§2.5, §2.6).
 */

export interface GatewayConfig {
  /** This gateway's certificate and the private CA. */
  tls: NodeTls
  /** Take `X-Forwarded-For` / `-Proto` from the caller (behind your own TLS proxy only). */
  trustProxy?: boolean
  /** The largest request body forwarded. Default 64 MiB. */
  maxBodyBytes?: number
  /** How long the list of nodes is reused before it is read again. Default 1 s. */
  nodesTtlMs?: number
}

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024
/** The largest body from someone not signed in. */
export const ANONYMOUS_BODY_BYTES = 64 * 1024

/** Headers about one hop of a connection, never forwarded (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

class BodyTooLarge extends Error {}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > limit) throw new BodyTooLarge()
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

/** What goes upstream: the caller's headers less hop-by-hop ones and any principal it sent, plus ours. */
export function forwardHeaders(req: IncomingMessage, body: Buffer, principal: Principal | undefined, trustProxy: boolean): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {}
  const connectionTokens = new Set((first(req.headers.connection) ?? '').split(',').map(token => token.trim().toLowerCase()).filter(Boolean))
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || connectionTokens.has(name) || name === PRINCIPAL_HEADER) continue
    if (name.startsWith('x-forwarded-') && !trustProxy) continue
    headers[name] = value
  }
  const address = req.socket.remoteAddress ?? ''
  const forwardedFor = trustProxy ? first(req.headers['x-forwarded-for']) : undefined
  headers['x-forwarded-for'] = forwardedFor ? `${forwardedFor}, ${address}` : address
  const encrypted = 'encrypted' in req.socket && req.socket.encrypted === true
  headers['x-forwarded-proto'] = (trustProxy ? first(req.headers['x-forwarded-proto']) : undefined) ?? (encrypted ? 'https' : 'http')
  const host = (trustProxy ? first(req.headers['x-forwarded-host']) : undefined) ?? req.headers.host
  if (host) headers['x-forwarded-host'] = host
  headers['content-length'] = String(body.length)
  if (principal) headers[PRINCIPAL_HEADER] = encodePrincipal(principal)
  return headers
}

function responseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value
  }
  return out
}

/** Mount on a gateway process, with read-only `ctx.accounts` and `ctx.leases`. */
export const gateway = {
  name: 'gateway',
  inject: ['accounts', 'leases', 'webServer'],
  apply(ctx: Context, config: GatewayConfig): void {
    const accounts: AccountService = ctx.get('accounts')
    const leases: LeaseService = ctx.get('leases')
    const web = ctx.get('webServer')
    const limit = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
    const trustProxy = config.trustProxy === true
    const agent = new Agent({ keepAlive: true, ...clientTlsOptions(config.tls, 'agent') })
    ctx.fiber.effect(() => () => agent.destroy(), 'gateway/agent')

    let cachedNodes: { at: number; nodes: Promise<NodeInfo[]> } | undefined
    const nodes = (): Promise<NodeInfo[]> => {
      const now = performance.now()
      if (!cachedNodes || now - cachedNodes.at > (config.nodesTtlMs ?? 1_000)) {
        const read = leases.nodes()
        cachedNodes = { at: now, nodes: read }
        read.catch(() => { if (cachedNodes?.nodes === read) cachedNodes = undefined })
      }
      return cachedNodes.nodes
    }

    /** The node to try for a request: the key's owner, else where the key belongs, else any. */
    const target = async (key: string | undefined, not?: string): Promise<NodeInfo | undefined> => {
      if (key) {
        const owner = await leases.owner(key)
        if (owner?.node && owner.node.id !== not && servingNodes([{ ...owner.node, draining: false }]).length) return owner.node
        return placeKey(key, (await nodes()).filter(node => node.id !== not))
      }
      const choices = servingNodes(await nodes()).filter(node => node.id !== not)
      return choices[Math.floor(Math.random() * choices.length)]
    }

    const send = (node: NodeInfo, req: IncomingMessage, url: URL, headers: OutgoingHttpHeaders, body: Buffer, res: ServerResponse): Promise<IncomingMessage> =>
      new Promise((done, fail) => {
        const upstream = httpsRequest(new URL(`${url.pathname}${url.search}`, node.internalUrl), { method: req.method ?? 'GET', headers, agent }, done)
        upstream.once('error', fail)
        // The caller went away: stop the upstream request (and its run's stream) too.
        res.once('close', () => { if (!res.writableFinished) upstream.destroy() })
        upstream.end(body)
      })

    const forward = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
      const token = requestToken(req)
      const principal = token ? await accounts.authenticate(token) : undefined
      const method = (req.method ?? 'GET').toUpperCase()
      if (url.pathname.startsWith('/api/') && !isPublicRoute(method, url.pathname)) {
        if (!principal) return sendError(res, 401, 'sign in to this tnega server')
        if (principal.device.kind !== 'client') return sendError(res, 403, 'a daemon token cannot use this API')
      }
      // Only a client device speaks for a person on the API.
      const person = principal?.device.kind === 'client' ? principal : undefined
      let body: Buffer
      try {
        // Someone not signed in gets a small body: sign-in and pairing need little, and the edge is public.
        body = await readBody(req, person ? limit : Math.min(limit, ANONYMOUS_BODY_BYTES))
      } catch (error) {
        if (error instanceof BodyTooLarge) return sendError(res, 413, 'request body too large')
        throw error
      }
      const headers = forwardHeaders(req, body, person, trustProxy)
      const key = ownerKey(url, person?.account.id)
      let node = await target(key)
      for (let attempt = 0; ; attempt++) {
        if (!node) return sendError(res, 503, 'no agent node is serving; try again shortly')
        let upstream: IncomingMessage
        try {
          upstream = await send(node, req, url, headers, body, res)
        } catch (error) {
          if (res.destroyed) return
          // Nothing reached a node that refused the connection (it stopped): try where the key goes now, once.
          if (attempt === 0 && Reflect.get(error instanceof Error ? error : {}, 'code') === 'ECONNREFUSED') {
            cachedNodes = undefined
            node = await target(key, node.id)
            continue
          }
          return sendError(res, 502, 'the agent node for this request did not answer; try again shortly')
        }
        if (upstream.statusCode === MISDIRECTED && attempt > 0) {
          upstream.resume()
          return sendError(res, 503, 'this workspace is moving between nodes; try again shortly')
        }
        if (upstream.statusCode === MISDIRECTED && key) {
          // The key moved between our look and its claim: ask the owner it names, once.
          upstream.resume()
          const owner = first(upstream.headers[OWNER_HEADER])
          const named = owner ? servingNodes(await nodes()).find(entry => entry.id === owner) : undefined
          node = named ?? await target(key, node.id)
          continue
        }
        res.writeHead(upstream.statusCode ?? 502, responseHeaders(upstream.headers))
        // Server-sent events go out as they come.
        res.flushHeaders()
        // A node that stops mid-stream ends the caller's response too, so the client sees the cut and recovers.
        pipeline(upstream, res, error => { if (error && !res.destroyed) res.destroy() })
        return
      }
    }

    ctx.fiber.effect(() => web.registerFallback(forward), 'gateway/forward')
  },
}

export const name = '@tnega/gateway'
