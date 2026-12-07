import { Agent, request as httpsRequest } from 'node:https'
import { pipeline, type Duplex } from 'node:stream'
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { encodePrincipal, isPublicRoute, PRINCIPAL_HEADER, requestToken, type AccountService, type Principal } from '@tnega/accounts'
import { attachPath, MISDIRECTED, OWNER_HEADER, ownerKey, placeKey, servingNodes } from '@tnega/gateway-routing'
import { leaseKeys, type LeaseService, type NodeInfo } from '@tnega/leases'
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
 *
 * **A run's stream** (§2.5) that ends before its last frame, because its
 * node stopped, stays open: the gateway asks the session's new owner to
 * `attach` and goes on with its frames (the resumed turn, or `done`).
 *
 * **Daemons** (§2.6) dial `/daemon` here like any server. The gateway checks
 * the daemon token, finds the key the daemon belongs to (its box's, else
 * `device:<id>`), and splices the WebSocket to that key's node, which runs
 * the handshake and keeps the link. When that node lets the key go or stops,
 * the socket ends and the daemon dials again, landing on the new owner.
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
  /** The key a daemon belongs to: its box's (the composition reads the box table). Default `device:<id>`. */
  daemonKey?: (principal: Principal) => Promise<string | undefined>
  /** How long a cut run stream is kept open while its new node is found. Default 90 s (a dead node's leases run out in 30). */
  streamRepairMs?: number
}

/** Whether the caller of `res` went away or its response is over: nothing more can reach it. */
function callerGone(res: ServerResponse): boolean {
  return res.destroyed || res.closed || res.writableEnded
}

/** A frame that ends a run's stream: after it there is nothing to pick up. */
const LAST_FRAME = /^event: ?(done|error)\s*$/m
/** Frames end at a blank line. */
const FRAME_END = /\r?\n\r?\n/

/**
 * Hand a run's server-sent events to the caller whole frame by whole frame,
 * so a cut never leaves half a frame for the next node's frames to join.
 * Resolves true once the run's last frame went out, false if the stream was
 * cut before it.
 */
function relayFrames(upstream: IncomingMessage, res: ServerResponse): Promise<boolean> {
  return new Promise(settle => {
    let buffer = ''
    let finished = false
    let settled = false
    const end = (): void => {
      if (settled) return
      settled = true
      res.off('close', stop)
      settle(finished)
    }
    const stop = (): void => { upstream.destroy() }
    res.once('close', stop)
    upstream.setEncoding('utf8')
    upstream.on('data', (chunk: string) => {
      buffer += chunk
      for (let match = FRAME_END.exec(buffer); match; match = FRAME_END.exec(buffer)) {
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        if (LAST_FRAME.test(frame)) finished = true
        if (callerGone(res)) continue
        if (!res.write(`${frame}\n\n`) && !upstream.isPaused()) {
          upstream.pause()
          res.once('drain', () => upstream.resume())
        }
      }
    })
    upstream.once('end', end)
    upstream.on('error', end)
    upstream.once('close', end)
  })
}

/** Where daemons dial, here and on agent nodes. */
export const DAEMON_PATH = '/daemon'

/** Request headers a WebSocket upgrade carries on to the node; everything else hop-by-hop stays. */
const UPGRADE_HEADERS = new Set(['connection', 'upgrade'])

const STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 403: 'Forbidden', 421: 'Misdirected Request', 502: 'Bad Gateway', 503: 'Service Unavailable' }

/** Answer an upgrade with a plain HTTP error and close. */
function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  const text = `${reason}\n`
  socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(text)}\r\nconnection: close\r\n\r\n${text}`)
}

function bearer(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization
  return auth?.startsWith('Bearer ') ? auth.slice(7).trim() || undefined : undefined
}

function isRefused(error: unknown): boolean {
  return Reflect.get(error instanceof Error ? error : {}, 'code') === 'ECONNREFUSED'
}

export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024
/** The largest API body from someone not signed in: sign-in and pairing need little. */
export const ANONYMOUS_BODY_BYTES = 64 * 1024
/** The largest body to a path outside the API from someone not signed in: a webhook (GitHub sends up to 25 MB). */
export const WEBHOOK_BODY_BYTES = 25 * 1024 * 1024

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

/** The entries of `X-Forwarded-For`, however many headers carry them. */
function forwardedChain(value: string | string[] | undefined): string[] {
  const header = Array.isArray(value) ? value.join(',') : value
  return header?.split(',').map(entry => entry.trim()).filter(Boolean) ?? []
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
  // The last entry is the caller as the gateway knows it, which is what nodes read (rate limits, the device's address):
  // behind a trusted proxy, the address that proxy added; else the connection's own address.
  const address = req.socket.remoteAddress ?? ''
  const chain = trustProxy ? forwardedChain(req.headers['x-forwarded-for']) : []
  headers['x-forwarded-for'] = (chain.length ? chain : [address]).join(', ')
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

    const send = (node: NodeInfo, method: string, url: URL, headers: OutgoingHttpHeaders, body: Buffer, res: ServerResponse): Promise<IncomingMessage> =>
      new Promise((done, fail) => {
        const upstream = httpsRequest(new URL(`${url.pathname}${url.search}`, node.internalUrl), { method, headers, agent }, done)
        upstream.once('error', fail)
        // The caller went away: stop the upstream request (and its run's stream) too.
        const gone = (): void => { if (!res.writableFinished) upstream.destroy() }
        res.once('close', gone)
        upstream.once('close', () => res.off('close', gone))
        upstream.end(body)
      })

    /**
     * A run's stream that ended before its last frame (its node stopped):
     * keep the caller's response open, find the node that owns the session
     * now, and go on with that node's `attach` answer (§2.5). Gives up after
     * `streamRepairMs`, or when the node says there is nothing to attach to;
     * the caller then reads the Session as after any cut.
     */
    const repair = async (key: string | undefined, url: URL, attach: string, headers: OutgoingHttpHeaders, res: ServerResponse): Promise<void> => {
      const deadline = performance.now() + (config.streamRepairMs ?? 90_000)
      const at = new URL(`${attach}${url.search}`, 'http://localhost')
      // An empty JSON object: nodes take API writes only as JSON (415 otherwise).
      const empty = Buffer.from('{}')
      const asked = { ...headers, 'content-type': 'application/json', 'content-length': String(empty.length) }
      let wait = 250
      let named: string | undefined
      while (!callerGone(res) && performance.now() < deadline) {
        // Nothing but a comment: it keeps the caller's connection (and any proxy before it) open.
        res.write(': reconnecting\n\n')
        // The owner a node named is asked at once; anyone else after a growing pause.
        await new Promise(resolve => setTimeout(resolve, named ? 50 : wait))
        if (!named) wait = Math.min(wait * 2, 2_000)
        if (callerGone(res)) return
        cachedNodes = undefined
        const node = named ? servingNodes(await nodes()).find(entry => entry.id === named) ?? await target(key) : await target(key)
        named = undefined
        if (!node) continue
        let upstream: IncomingMessage
        try {
          upstream = await send(node, 'POST', at, asked, empty, res)
        } catch {
          continue
        }
        const status = upstream.statusCode ?? 502
        if (status === 200 && String(upstream.headers['content-type'] ?? '').startsWith('text/event-stream')) {
          if (await relayFrames(upstream, res)) return
          wait = 250
          continue
        }
        upstream.resume()
        if (status === MISDIRECTED) {
          named = first(upstream.headers[OWNER_HEADER])
          continue
        }
        // Still held by the node that stopped, or no node free yet: ask again. Anything else: nothing to pick up.
        if (status !== 409 && status !== 502 && status !== 503) return
      }
    }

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
        // Someone not signed in gets a small API body (the edge is public); webhooks outside the API carry more.
        const anonymous = url.pathname.startsWith('/api/') ? ANONYMOUS_BODY_BYTES : WEBHOOK_BODY_BYTES
        body = await readBody(req, person ? limit : Math.min(limit, anonymous))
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
          upstream = await send(node, method, url, headers, body, res)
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
        const attach = upstream.statusCode === 200 && String(upstream.headers['content-type'] ?? '').startsWith('text/event-stream')
          ? attachPath(method, url.pathname)
          : undefined
        if (attach && person) {
          // A run's stream: if its node stops before the run ends, go on with the node that has it next.
          if (!await relayFrames(upstream, res) && !callerGone(res)) await repair(key, url, attach, headers, res)
          if (!res.destroyed && !res.writableEnded) res.end()
          return
        }
        // A node that stops mid-stream ends the caller's response too, so the client sees the cut and recovers.
        pipeline(upstream, res, error => { if (error && !res.destroyed) res.destroy() })
        return
      }
    }

    ctx.fiber.effect(() => web.registerFallback(forward), 'gateway/forward')

    // Daemons: spliced to the node that owns their key (§2.6).
    const spliced = new Set<Duplex>()
    ctx.fiber.effect(() => () => { for (const socket of spliced) socket.destroy() }, 'gateway/daemons')

    type Dialled = { upgraded: true; res: IncomingMessage; socket: Duplex; head: Buffer } | { upgraded: false; res: IncomingMessage }
    const dial = (node: NodeInfo, url: URL, headers: OutgoingHttpHeaders, daemon: Duplex): Promise<Dialled> =>
      new Promise((done, fail) => {
        // A socket of its own (no pooled agent): once upgraded it belongs to the daemon.
        const upstream = httpsRequest(new URL(`${url.pathname}${url.search}`, node.internalUrl), { method: 'GET', headers, agent: false, ...clientTlsOptions(config.tls, 'agent') })
        // The daemon went away while the node was being asked: stop asking.
        const gone = (): void => { upstream.destroy() }
        daemon.once('close', gone)
        upstream.once('upgrade', (res, socket, head) => {
          daemon.off('close', gone)
          if (daemon.destroyed) socket.destroy()
          done({ upgraded: true, res, socket, head })
        })
        upstream.once('close', () => daemon.off('close', gone))
        upstream.once('response', res => done({ upgraded: false, res }))
        upstream.once('error', fail)
        upstream.end()
      })

    const splice = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
      socket.on('error', () => socket.destroy())
      const token = bearer(req)
      const principal = token ? await accounts.authenticate(token) : undefined
      if (!principal) return refuseUpgrade(socket, 401, 'a daemon needs a valid device token')
      if (principal.device.kind !== 'daemon') return refuseUpgrade(socket, 403, 'this token is not a daemon token')
      let key: string
      try {
        key = (await config.daemonKey?.(principal)) ?? leaseKeys.device(principal.device.id)
      } catch {
        // Not knowing whose box this is, never send it by another key: the daemon dials again.
        return refuseUpgrade(socket, 503, 'could not look up this daemon; try again shortly')
      }
      const url = new URL(req.url ?? DAEMON_PATH, 'http://localhost')
      const headers = forwardHeaders(req, Buffer.alloc(0), undefined, trustProxy)
      delete headers['content-length']
      for (const name of UPGRADE_HEADERS) {
        const value = req.headers[name]
        if (value !== undefined) headers[name] = value
      }
      let node = await target(key)
      for (let attempt = 0; ; attempt++) {
        if (socket.destroyed) return
        if (!node) return refuseUpgrade(socket, 503, 'no agent node is serving; try again shortly')
        let dialled: Dialled
        try {
          dialled = await dial(node, url, headers, socket)
        } catch (error) {
          if (attempt === 0 && isRefused(error)) {
            cachedNodes = undefined
            node = await target(key, node.id)
            continue
          }
          return refuseUpgrade(socket, 502, 'the agent node for this daemon did not answer; try again shortly')
        }
        if (!dialled.upgraded) {
          const status = dialled.res.statusCode ?? 502
          dialled.res.resume()
          if (status === MISDIRECTED && attempt === 0) {
            const owner = first(dialled.res.headers[OWNER_HEADER])
            const named = owner ? servingNodes(await nodes()).find(entry => entry.id === owner) : undefined
            node = named ?? await target(key, node.id)
            continue
          }
          return refuseUpgrade(socket, status === MISDIRECTED ? 503 : status, status === MISDIRECTED ? 'this box is moving between nodes; try again shortly' : 'the agent node refused this daemon')
        }
        const { res, socket: upstream, head: upstreamHead } = dialled
        if (socket.destroyed) {
          upstream.destroy()
          return
        }
        // The node's 101 goes to the daemon as it came; from here bytes flow both ways untouched.
        const lines = [`HTTP/1.1 101 ${res.statusMessage ?? 'Switching Protocols'}`]
        for (let index = 0; index + 1 < res.rawHeaders.length; index += 2) lines.push(`${res.rawHeaders[index]}: ${res.rawHeaders[index + 1]}`)
        socket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (upstreamHead.length) socket.write(upstreamHead)
        if (head.length) upstream.write(head)
        spliced.add(socket)
        spliced.add(upstream)
        const end = (): void => {
          spliced.delete(socket)
          spliced.delete(upstream)
          socket.destroy()
          upstream.destroy()
        }
        // Either side ending ends both: a daemon whose node let it go dials again.
        upstream.on('error', end)
        upstream.on('close', end)
        socket.on('close', end)
        socket.pipe(upstream)
        upstream.pipe(socket)
        return
      }
    }
    ctx.fiber.effect(() => web.registerUpgrade(DAEMON_PATH, (req, socket, head) => {
      splice(req, socket, head).catch(() => { if (!socket.destroyed) socket.destroy() })
    }), 'gateway/daemon-door')
  },
}

export const name = '@tnega/gateway'
