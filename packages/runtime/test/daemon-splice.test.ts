import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { accountsPg, type SqlClient } from '@tnega/accounts-pg'
import { connectWebSocket, startDaemon, type Daemon } from '@tnega/daemon'
import { leasesPg } from '@tnega/leases-pg'
import { memoryNodeTls, serverTlsOptions } from '@tnega/mtls'
import { sendError, webServer, type WebServerService } from '@tnega/web-kit'
import { agentNodeCapability, daemonDoorCapability, gatewayCapability, ownedDaemonAdmit } from '../src/index.js'

/**
 * v2 gateway §2.6 in one process: a daemon dials the gateway, which splices
 * it to the agent node that owns the daemon's key; when that node stops, the
 * daemon dials again and lands on the other one.
 */

const tls = memoryNodeTls()
let db: PGlite
let dir: string
let accountId = ''
const cleanups: Array<() => Promise<void>> = []
const daemons: Daemon[] = []

const sql: SqlClient = {
  query: (text, params) => db.query(text, params),
  transaction: work => db.transaction(tx => work({ query: (text, params) => tx.query(text, params) })),
}

beforeAll(async () => {
  db = new PGlite()
  dir = await mkdtemp(join(tmpdir(), 'tnega-splice-'))
  const setup = new Context()
  await setup.plugin(accountsPg, { sql })
  accountId = (await setup.get('accounts').createAccount({ login: 'owner', role: 'owner', password: 'correct horse battery' })).id
  await setup.fiber.dispose()
})
afterAll(async () => {
  await db.close()
  await rm(dir, { recursive: true, force: true })
})
afterEach(async () => {
  await Promise.all(daemons.splice(0).map(daemon => daemon.close().catch(() => undefined)))
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await db.exec('drop table if exists lease; drop table if exists lease_node')
})

function serve(web: WebServerService, server: Server): void {
  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (await web.guard(req, res, url)) return
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route' || match.kind === 'fallback') await match.handler(req, res, url)
      else sendError(res, 404, 'not found')
    })().catch(error => { if (!res.headersSent) sendError(res, 500, String(error)) })
  })
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const handler = web.upgrade(new URL(req.url ?? '/', 'http://localhost').pathname)
    if (handler) handler(req, socket, head)
    else socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
  })
}

interface Node { id: string; ctx: Context; stop(): Promise<void> }

async function agentNode(id: string): Promise<Node> {
  const ctx = new Context()
  await ctx.plugin(webServer)
  const web = ctx.get('webServer')
  const server = createHttpsServer(serverTlsOptions(tls.agent))
  serve(web, server)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const url = `https://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  await ctx.plugin(accountsPg, { sql })
  await ctx.plugin(daemonDoorCapability, { admit: ownedDaemonAdmit(ctx) })
  await ctx.plugin(leasesPg, { sql, nodeId: id, role: 'agent', internalUrl: url, heartbeatMs: 0 })
  await ctx.plugin(agentNodeCapability, {})
  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    // The daemon door closes its links (upgraded sockets the server no longer tracks) and the node leaves.
    await ctx.fiber.dispose()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  }
  cleanups.push(stop)
  return { id, ctx, stop }
}

async function startGateway(): Promise<string> {
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(gatewayCapability, { sql, tls: tls.gateway })
  const server = createHttpServer()
  serve(ctx.get('webServer'), server)
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    await ctx.fiber.dispose()
  })
  const address = server.address()
  return `ws://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function dial(base: string, token: string): Daemon {
  const daemon = startDaemon({
    connect: () => connectWebSocket(`${base}/daemon`, { token }),
    workspaces: [{ path: dir }],
    reconnect: { minDelayMs: 20, maxDelayMs: 100 },
    terminals: false,
  })
  daemons.push(daemon)
  return daemon
}

it('splices a daemon to the node that owns its key, and to the other node when that one stops', async () => {
  const [a, b] = [await agentNode('node-a'), await agentNode('node-b')]
  const base = await startGateway()
  const accounts = a.ctx.get('accounts')
  const issued = await accounts.createDevice(accountId, { kind: 'daemon', name: 'laptop' }, accountId)
  const deviceId = issued.principal.device.id
  dial(base, issued.token)
  const on = (node: Node): boolean => node.ctx.get('daemons').get(deviceId) !== undefined
  await until(() => on(a) || on(b))
  const [first, second] = on(a) ? [a, b] : [b, a]
  expect(on(second)).toBe(false)
  // The node holds the daemon's key while the link is open.
  expect(first.ctx.get('ownedKeys').keys()).toContain(`device:${deviceId}`)
  // The link works through the splice: the node asks the daemon something.
  const link = first.ctx.get('daemons').get(deviceId)?.link
  await expect(link?.call('fs/stat', { workspaceId: link.workspaces[0]?.id ?? '', path: '.' })).resolves.toBeDefined()

  await first.stop()
  await until(() => on(second), 8_000)
  expect(second.ctx.get('ownedKeys').keys()).toContain(`device:${deviceId}`)
})

it('closes a daemon\'s link when its node loses the key, and the daemon comes back once the key is free', async () => {
  const [a, b] = [await agentNode('node-a'), await agentNode('node-b')]
  const base = await startGateway()
  const issued = await a.ctx.get('accounts').createDevice(accountId, { kind: 'daemon', name: 'box' }, accountId)
  const deviceId = issued.principal.device.id
  dial(base, issued.token)
  const on = (node: Node): boolean => node.ctx.get('daemons').get(deviceId) !== undefined
  await until(() => on(a) || on(b))
  const first = on(a) ? a : b
  const link = first.ctx.get('daemons').get(deviceId)?.link
  // The key went elsewhere while this node was cut off from the database.
  await db.query(`update lease set node_id = 'node-z', epoch = epoch + 1 where key = $1`, [`device:${deviceId}`])
  await first.ctx.get('ownedKeys').tick()
  await until(() => link?.closed === true)
  // node-z never comes; once its lease is gone the daemon lands on a serving node again.
  await db.query(`update lease set until = '-infinity' where key = $1`, [`device:${deviceId}`])
  await until(() => on(a) || on(b), 8_000)
})

it('refuses a daemon with no token, or with a client token, at the gateway', async () => {
  await agentNode('node-a')
  const base = await startGateway()
  await expect(connectWebSocket(`${base}/daemon`, { connectTimeoutMs: 2_000 })).rejects.toThrow()
  const accounts = new Context()
  await accounts.plugin(accountsPg, { sql })
  const client = await accounts.get('accounts').createDevice(accountId, { kind: 'client', name: 'browser' }, accountId)
  await accounts.fiber.dispose()
  await expect(connectWebSocket(`${base}/daemon`, { token: client.token, connectTimeoutMs: 2_000 })).rejects.toThrow()
})
