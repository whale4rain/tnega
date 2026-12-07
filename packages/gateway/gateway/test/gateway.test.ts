import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { encodePrincipal, PRINCIPAL_HEADER } from '@tnega/accounts'
import { accountsPg, type SqlClient } from '@tnega/accounts-pg'
import { accountsRoutes } from '@tnega/accounts-routes'
import { leasesPg } from '@tnega/leases-pg'
import { memoryNodeTls, peerRole, serverTlsOptions } from '@tnega/mtls'
import { ownerGuard } from '@tnega/owner-guard'
import { ownerKey, placeKey } from '@tnega/gateway-routing'
import { readJsonBody, sendError, sendJson, webServer, type WebServerService } from '@tnega/web-kit'
import { gateway, type GatewayConfig } from '../src/index.js'
import { request as httpRequest } from 'node:http'
import type { Duplex } from 'node:stream'

/**
 * A gateway and two agent nodes on one database, in one process: the agent
 * nodes run the real sign-in guard (trusting the gateway's certificate) and
 * the owner guard; a stand-in route plays a session's runs, kept in the
 * database like the Session log, so whichever node serves sees the history.
 */

const PASSWORD = 'correct horse battery'
const tls = memoryNodeTls()
let db: PGlite
let membersRoot: string
const cleanups: Array<() => Promise<void>> = []

const sql: SqlClient = {
  query: (text, params) => db.query(text, params),
  transaction: work => db.transaction(tx => work({ query: (text, params) => tx.query(text, params) })),
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec('create table turn (session text not null, node text not null, prompt text not null, at serial)')
  membersRoot = await mkdtemp(join(tmpdir(), 'tnega-gateway-'))
  const setup = new Context()
  await setup.plugin(accountsPg, { sql })
  await setup.get('accounts').createAccount({ login: 'owner', role: 'owner', password: PASSWORD })
  await setup.fiber.dispose()
})
afterAll(async () => {
  await db.close()
  await rm(membersRoot, { recursive: true, force: true })
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await db.exec('delete from turn; drop table if exists lease; drop table if exists lease_node')
})

function serve(web: WebServerService) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (await web.guard(req, res, url)) return
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route' || match.kind === 'fallback') await match.handler(req, res, url)
      else sendError(res, 404, 'not found')
    } catch (error) {
      if (!res.headersSent) sendError(res, 500, String(error))
    }
  }
}

interface AgentNode { id: string; url: string; stop(): Promise<void> }

async function agentNode(id: string): Promise<AgentNode> {
  const ctx = new Context()
  await ctx.plugin(webServer)
  const web = ctx.get('webServer')
  const server = createHttpsServer(serverTlsOptions(tls.agent), (req, res) => { void serve(web)(req, res) })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const url = `https://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  await ctx.plugin(accountsPg, { sql })
  await ctx.plugin(accountsRoutes, { membersRoot, forwarded: (req: IncomingMessage) => peerRole(req.socket) === 'gateway' })
  await ctx.plugin(leasesPg, { sql, nodeId: id, role: 'agent', internalUrl: url, heartbeatMs: 0 })
  await ctx.plugin(ownerGuard, {})
  web.register({
    kind: 'prefix', method: 'POST', path: '/api/sessions/',
    handler: async (req, res, reqUrl) => {
      const session = reqUrl.pathname.split('/')[3] ?? ''
      const body = await readJsonBody(req, 1024)
      await db.query('insert into turn (session, node, prompt) values ($1, $2, $3)', [session, id, String(body.prompt)])
      const { rows } = await db.query<{ node: string; prompt: string }>('select node, prompt from turn where session = $1 order by at', [session])
      sendJson(res, 200, { node: id, login: web.attributes(req).principal?.login, history: rows.map(row => `${row.node}:${row.prompt}`) })
    },
  })
  // A stream whose node goes away after the first event.
  web.register({
    kind: 'exact', method: 'GET', path: '/api/stream',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"first"}\n\n')
      setTimeout(() => res.socket?.destroy(), 50)
    },
  })
  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    await ctx.fiber.dispose()
  }
  // A run whose node stops mid-frame, and the attach the next node answers (after refusing once, as if the Session were still held).
  web.register({
    kind: 'exact', method: 'POST', path: '/api/sessions/live/runs',
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`event: message_delta\ndata: {"type":"message_delta","text":"${id}-1"}\n\n`)
      res.write('event: message_delta\ndata: {"ty')
      setTimeout(() => { void stop() }, 50)
    },
  })
  web.register({
    kind: 'exact', method: 'POST', path: '/api/sessions/live/attach',
    handler: (req, res) => {
      // Like a real node: API writes only as JSON.
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return sendError(res, 415, 'content-type must be application/json')
      attaches.push({ node: id, workspace: new URL(req.url ?? '/', 'http://localhost').searchParams.get('workspace') ?? '' })
      if (attaches.length === 1) return sendError(res, 409, 'session is still held by the node that stopped')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`event: message_delta\ndata: {"type":"message_delta","text":"${id}-2"}\n\n`)
      res.end('event: done\ndata: {"type":"done"}\n\n')
    },
  })
  cleanups.push(stop)
  return { id, url, stop }
}

const attaches: Array<{ node: string; workspace: string }> = []

async function startGateway(nodesTtlMs = 0, extra: Partial<GatewayConfig> = {}): Promise<string> {
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(accountsPg, { sql, readOnly: true })
  await ctx.plugin(leasesPg, { sql, nodeId: 'gw', role: 'gateway', readOnly: true })
  await ctx.plugin(gateway, { tls: tls.gateway, nodesTtlMs, ...extra })
  const web = ctx.get('webServer')
  const server: Server = createHttpServer((req, res) => { void serve(web)(req, res) })
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const handler = web.upgrade(new URL(req.url ?? '/', 'http://localhost').pathname)
    if (handler) handler(req, socket, head)
    else socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    await ctx.fiber.dispose()
  })
  const address = server.address()
  return `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
}

async function signIn(base: string): Promise<string> {
  const response = await fetch(`${base}/api/auth/session`, {
    method: 'POST',
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'owner', password: PASSWORD, token: true }),
  })
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  const token = typeof body === 'object' && body !== null ? Reflect.get(body, 'token') : undefined
  if (typeof token !== 'string') throw new Error('no token')
  return token
}

const WORKSPACE = '/srv/work/app'

async function run(base: string, token: string | undefined, prompt: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/sessions/s1/runs?workspace=${encodeURIComponent(WORKSPACE)}`, {
    method: 'POST',
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ prompt }),
  })
  const body: unknown = await response.json()
  return { status: response.status, body: typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body)) : {} }
}

/** A request straight to an agent node's private door, with the given TLS identity. */
function direct(node: AgentNode, options: { cert?: string; key?: string; headers?: Record<string, string> }): Promise<number> {
  return new Promise((done, fail) => {
    const req = httpsRequest(new URL(`/api/sessions/s1/runs?workspace=${encodeURIComponent(WORKSPACE)}`, node.url), {
      method: 'POST', ca: tls.agent.ca, cert: options.cert, key: options.key, checkServerIdentity: () => undefined,
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', ...options.headers },
    }, res => { res.resume(); done(res.statusCode ?? 0) })
    req.once('error', fail)
    req.end(JSON.stringify({ prompt: 'direct' }))
  })
}

it('signs in through the gateway, and keeps a session on its node until the node goes, then on the next one', async () => {
  const a = await agentNode('a')
  const base = await startGateway()
  const token = await signIn(base)
  expect(await run(base, token, 'start')).toEqual({ status: 200, body: { node: 'a', login: 'owner', history: ['a:start'] } })
  const b = await agentNode('b')
  // A holds the workspace: the gateway sends the next turn there, wherever hashing would put it.
  expect((await run(base, token, 'again')).body.node).toBe('a')
  await a.stop()
  // The turn moves to B, which sees everything A wrote.
  expect(await run(base, token, 'steer')).toEqual({ status: 200, body: { node: 'b', login: 'owner', history: ['a:start', 'a:again', 'b:steer'] } })
  await b.stop()
})

it('sends a workspace nobody holds to the node rendezvous hashing picks', async () => {
  const nodes = [await agentNode('a'), await agentNode('b')]
  const base = await startGateway()
  const token = await signIn(base)
  const { body } = await run(base, token, 'start')
  const accountId = Reflect.get(await (await fetch(`${base}/api/auth/session`, { headers: { 'x-tnega-client': '1', authorization: `Bearer ${token}` } })).json() as object, 'account')
  const id = typeof accountId === 'object' && accountId !== null ? String(Reflect.get(accountId, 'id')) : ''
  const key = ownerKey(new URL(`http://x/api/sessions?workspace=${encodeURIComponent(WORKSPACE)}`), id) ?? ''
  const expected = placeKey(key, nodes.map(node => ({ id: node.id, internalUrl: node.url, role: 'agent', draining: false })))
  expect(body.node).toBe(expected?.id)
})

it('refuses at the edge a request with no token, or an unknown one', async () => {
  await agentNode('a')
  const base = await startGateway()
  expect((await run(base, undefined, 'x')).status).toBe(401)
  expect((await run(base, 'tnk_not-a-token', 'x')).status).toBe(401)
})

it('answers 503 when no agent node serves', async () => {
  const a = await agentNode('a')
  const base = await startGateway()
  const token = await signIn(base)
  await a.stop()
  expect((await run(base, token, 'x')).status).toBe(503)
})

it('lets only a gateway\'s certificate speak for a person on an agent node', async () => {
  const a = await agentNode('a')
  const base = await startGateway()
  await signIn(base)
  const setup = new Context()
  await setup.plugin(accountsPg, { sql, bootstrap: false })
  const owner = await setup.get('accounts').findAccount('owner')
  await setup.fiber.dispose()
  if (!owner) throw new Error('no owner')
  const principal = encodePrincipal({ account: owner, device: { id: '00000000-0000-0000-0000-00000000000a', accountId: owner.id, kind: 'client', name: 'test', revoked: false } })
  // No certificate: the TLS handshake fails.
  await expect(direct(a, {})).rejects.toThrow()
  // Another agent node's certificate may connect, but not vouch for anyone.
  expect(await direct(a, { cert: tls.agent.cert, key: tls.agent.key, headers: { [PRINCIPAL_HEADER]: principal } })).toBe(403)
  // A gateway's may.
  expect(await direct(a, { cert: tls.gateway.cert, key: tls.gateway.key, headers: { [PRINCIPAL_HEADER]: principal } })).toBe(200)
})

it('tries the next node when the one it remembered has stopped', async () => {
  const a = await agentNode('a')
  const b = await agentNode('b')
  // A gateway that keeps its list of nodes for a while still has the stopped one in it.
  const base = await startGateway(60_000)
  const token = await signIn(base)
  const first = await run(base, token, 'start')
  const served = first.body.node === 'a' ? a : b
  await served.stop()
  const next = await run(base, token, 'again')
  expect(next.status).toBe(200)
  expect(next.body.node).not.toBe(served.id)
})

it('ends the caller\'s stream when its node goes away mid-stream', async () => {
  await agentNode('a')
  const base = await startGateway()
  const token = await signIn(base)
  const response = await fetch(`${base}/api/stream`, { headers: { 'x-tnega-client': '1', authorization: `Bearer ${token}` } })
  expect(response.status).toBe(200)
  // The body ends (with an error or not) instead of hanging.
  const outcome = await response.text().then(text => text, () => 'cut')
  expect(outcome === 'cut' || outcome.includes('first')).toBe(true)
}, 10_000)

it('keeps a run\'s stream open when its node stops, and goes on with the node that picks the run up', async () => {
  attaches.length = 0
  await agentNode('a')
  await agentNode('b')
  const base = await startGateway()
  const token = await signIn(base)
  const response = await fetch(`${base}/api/sessions/live/runs?workspace=${encodeURIComponent(WORKSPACE)}`, {
    method: 'POST',
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'go' }),
  })
  expect(response.status).toBe(200)
  const text = await response.text()
  const frames = text.split('\n\n').filter(frame => frame.trim() && !frame.startsWith(':'))
  // Whole frames only: the half frame the stopped node left is never joined to the next node's.
  const data = frames.map(frame => JSON.parse(frame.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? 'null'))
  const first = data[0]?.text
  expect(typeof first).toBe('string')
  const firstNode = String(first).slice(0, 1)
  const other = firstNode === 'a' ? 'b' : 'a'
  expect(data).toEqual([
    { type: 'message_delta', text: `${firstNode}-1` },
    { type: 'message_delta', text: `${other}-2` },
    { type: 'done' },
  ])
  // Asked again after the first answer said the Session was still held; for the same workspace.
  expect(attaches.map(entry => entry.workspace)).toEqual([WORKSPACE, WORKSPACE])
  expect(attaches.every(entry => entry.node === other)).toBe(true)
}, 15_000)

it('stops repairing a run\'s stream once its caller has gone', async () => {
  attaches.length = 0
  await agentNode('a')
  await agentNode('b')
  const base = await startGateway(0, { streamRepairMs: 3_000 })
  const token = await signIn(base)
  const caller = new AbortController()
  const response = await fetch(`${base}/api/sessions/live/runs?workspace=${encodeURIComponent(WORKSPACE)}`, {
    method: 'POST', signal: caller.signal,
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ prompt: 'go' }),
  })
  const reader = response.body?.getReader()
  await reader?.read()
  // The tab closes before the node stops: nobody is left to repair the stream for.
  caller.abort()
  await new Promise(resolve => setTimeout(resolve, 2_500))
  expect(attaches).toEqual([])
}, 10_000)

it('takes only a small body from someone not signed in', async () => {
  await agentNode('a')
  const base = await startGateway()
  const response = await fetch(`${base}/api/auth/session`, {
    method: 'POST',
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'owner', password: 'x'.repeat(100 * 1024) }),
  })
  expect(response.status).toBe(413)
  // A webhook outside the API carries more, and goes on to a node (which has no such route here).
  const hook = await fetch(`${base}/hooks/github`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ payload: 'x'.repeat(100 * 1024) }) })
  expect(hook.status).toBe(404)
})

it('answers a daemon 503 when it cannot look up whose box the daemon is', async () => {
  await agentNode('a')
  const base = await startGateway(0, { daemonKey: async () => { throw new Error('database went away') } })
  const setup = new Context()
  await setup.plugin(accountsPg, { sql })
  const owner = await setup.get('accounts').findAccount('owner')
  if (!owner) throw new Error('no owner')
  const daemon = await setup.get('accounts').createDevice(owner.id, { kind: 'daemon', name: 'box' }, owner.id)
  await setup.fiber.dispose()
  const status = await new Promise<number>((done, fail) => {
    const req = httpRequest(`${base}/daemon`, { headers: {
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': Buffer.alloc(16, 2).toString('base64'), authorization: `Bearer ${daemon.token}`,
    } })
    req.once('response', res => { res.resume(); done(res.statusCode ?? 0) })
    req.once('upgrade', () => fail(new Error('upgraded')))
    req.once('error', fail)
    req.end()
  })
  expect(status).toBe(503)
})

it('keeps the person behind a trusted proxy as the address nodes rate-limit, not the proxy', async () => {
  await agentNode('a')
  const base = await startGateway(0, { trustProxy: true })
  const attempt = (client: string) => fetch(`${base}/api/auth/session`, {
    method: 'POST',
    // What a TLS proxy in front of the gateway adds: whatever the client sent, then the client's address.
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json', 'x-forwarded-for': `10.9.9.9, ${client}` },
    body: JSON.stringify({ login: 'owner', password: 'wrong password' }),
  })
  let status = 0
  for (let tries = 0; tries < 20 && status !== 429; tries++) status = (await attempt('203.0.113.1')).status
  expect(status).toBe(429)
  // Someone else behind the same proxy is not locked out.
  expect((await attempt('203.0.113.2')).status).toBe(401)
})

it('locks out a client after its failures whichever agent node each attempt reaches', async () => {
  await agentNode('a')
  await agentNode('b')
  const base = await startGateway(0, { trustProxy: true })
  const statuses: number[] = []
  for (let tries = 0; tries < 6; tries++) {
    const response = await fetch(`${base}/api/auth/session`, {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.50' },
      body: JSON.stringify({ login: 'owner', password: 'wrong password' }),
    })
    statuses.push(response.status)
  }
  // Five failures, shared by both nodes through the database, then the lockout.
  expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
})
