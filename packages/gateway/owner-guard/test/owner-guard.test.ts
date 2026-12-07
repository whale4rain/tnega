import { createServer, type Server } from 'node:http'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { leasesPg, type SqlClient } from '@tnega/leases-pg'
import { sendJson, webServer } from '@tnega/web-kit'
import { MISDIRECTED, OWNER_HEADER, ownerKey } from '@tnega/gateway-routing'
import { ownerGuard, type GoneKey, type OwnerGuardConfig } from '../src/index.js'

let db: PGlite
const cleanups: Array<() => Promise<void>> = []
beforeAll(async () => { db = new PGlite(); await db.waitReady })
afterAll(async () => { await db.close() })
beforeEach(async () => { await db.exec('drop table if exists lease; drop table if exists lease_node') })
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sql: SqlClient = {
  query: (text, params) => db.query(text, params),
  transaction: work => db.transaction(tx => work({ query: (text, params) => tx.query(text, params) })),
}

interface Node { ctx: Context; base: string; stop(): Promise<void>; clock: { at: number } }

/** An agent node: leases, a stand-in sign-in that trusts `x-account`, the guard, and a route that says who served. */
async function node(id: string, config: OwnerGuardConfig = {}): Promise<Node> {
  const clock = { at: 0 }
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(leasesPg, { sql, nodeId: id, role: 'agent', internalUrl: `https://${id}`, heartbeatMs: 0, monotonic: () => clock.at })
  const web = ctx.get('webServer')
  web.registerGuard(req => {
    const account = req.headers['x-account']
    if (typeof account === 'string') web.attributes(req).principal = { accountId: account, login: account, role: 'member' }
    return false
  })
  await ctx.plugin(ownerGuard, { renewMs: 60_000, ...config })
  web.register({ kind: 'exact', method: 'GET', path: '/api/watch', handler: (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': open\n\n')
  } })
  web.register({ kind: 'prefix', method: '*', path: '/api/', handler: (_req, res) => sendJson(res, 200, { node: id }) })
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (await web.guard(req, res, url)) return
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route') await match.handler(req, res, url)
    })()
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  let stopped = false
  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
    await ctx.fiber.dispose()
  }
  cleanups.push(stop)
  return { ctx, base, stop, clock }
}

const ask = (target: Node, account = 'acc', workspace = '/w') =>
  fetch(`${target.base}/api/sessions?workspace=${encodeURIComponent(workspace)}`, { headers: { 'x-account': account } })

it('serves a workspace on the node that claims it, and sends others to that node', async () => {
  const a = await node('a')
  const b = await node('b')
  expect(await (await ask(a)).json()).toEqual({ node: 'a' })
  const refused = await ask(b)
  expect(refused.status).toBe(MISDIRECTED)
  expect(refused.headers.get(OWNER_HEADER)).toBe('a')
  // Another person's box for the same folder is another key.
  expect(await (await ask(b, 'other')).json()).toEqual({ node: 'b' })
  expect(a.ctx.get('ownedKeys').keys()).toHaveLength(1)
})

it('lets requests with no workspace through on any node', async () => {
  const a = await node('a')
  const response = await fetch(`${a.base}/api/config`, { headers: { 'x-account': 'acc' } })
  expect(await response.json()).toEqual({ node: 'a' })
  expect(a.ctx.get('ownedKeys').keys()).toEqual([])
})

it('hands the workspace over when its node stops', async () => {
  const a = await node('a')
  const b = await node('b')
  await ask(a)
  await a.stop()
  expect(await (await ask(b)).json()).toEqual({ node: 'b' })
})

it('lets a quiet key go after the idle time, but keeps one with a request open', async () => {
  const a = await node('a', { idleMs: 1_000 })
  const keys = a.ctx.get('ownedKeys')
  await ask(a)
  a.clock.at += 500
  await keys.tick()
  expect(keys.keys()).toHaveLength(1)
  a.clock.at += 600
  await keys.tick()
  expect(keys.keys()).toEqual([])
  const b = await node('b')
  expect(await (await ask(b)).json()).toEqual({ node: 'b' })
})

it('announces a key it lost and stops counting it as held', async () => {
  const a = await node('a')
  const keys = a.ctx.get('ownedKeys')
  const gone: GoneKey[] = []
  keys.onGone(event => { gone.push(event) })
  await ask(a)
  // Someone took the key over (its lease ran out while this node was cut off).
  await db.query(`update lease set node_id = 'z', epoch = epoch + 1`)
  await keys.tick()
  expect(gone).toEqual([{ key: ownerKey(new URL('http://x/api/sessions?workspace=/w'), 'acc'), workspace: '/w', reason: 'lost' }])
  expect(keys.keys()).toEqual([])
})

it('keeps a quiet key while the node says the workspace is busy, and lets go only after its listeners finish', async () => {
  const a = await node('a', { idleMs: 1_000 })
  const keys = a.ctx.get('ownedKeys')
  let busy = true
  keys.keepWhile((_key, workspace) => busy && workspace === '/w')
  const order: string[] = []
  keys.onGone(async event => {
    order.push(`${event.reason} ${event.workspace ?? ''}`)
    // The node drops what it keeps for the workspace; the key is still this node's meanwhile.
    order.push(`owner ${(await a.ctx.get('leases').owner(event.key))?.nodeId ?? 'none'}`)
  })
  await ask(a)
  a.clock.at += 5_000
  await keys.tick()
  expect(keys.keys()).toHaveLength(1)
  busy = false
  await keys.tick()
  expect(keys.keys()).toHaveLength(1)
  a.clock.at += 1_500
  await keys.tick()
  expect(keys.keys()).toEqual([])
  expect(order).toEqual(['released /w', 'owner a'])
  expect(await a.ctx.get('leases').owner(ownerKey(new URL('http://x/api/sessions?workspace=/w'), 'acc') ?? '')).toBeUndefined()
})

it('holds a key for a daemon, learns its workspace from a later request, and ends the hold when the key is lost', async () => {
  const a = await node('a')
  const keys = a.ctx.get('ownedKeys')
  const key = ownerKey(new URL('http://x/api/sessions?workspace=/w'), 'acc') ?? ''
  const gone: GoneKey[] = []
  keys.onGone(event => { gone.push(event) })
  let lost = 0
  // A box's daemon dials in before any request names the workspace.
  const held = await keys.hold(key, () => { lost += 1 })
  if (!held.held) throw new Error('expected to hold')
  expect(await (await ask(a)).json()).toEqual({ node: 'a' })
  await db.query(`update lease set node_id = 'z', epoch = epoch + 1`)
  await keys.tick()
  expect(lost).toBe(1)
  // What the node keeps for the workspace is dropped, because the request named it.
  expect(gone).toEqual([{ key, workspace: '/w', reason: 'lost' }])
  held.release()
})

it('shares a key between two holds on one node until both let go', async () => {
  const a = await node('a')
  const b = await node('b')
  const leases = a.ctx.get('leases')
  const key = ownerKey(new URL('http://x/api/sessions?workspace=/w'), 'acc') ?? ''
  const pool = await leases.claim(key)
  if (!pool.held) throw new Error('expected to hold')
  await ask(a)
  // The guard lets the quiet key go; the other claim (a box pool's) still holds it.
  await a.ctx.get('ownedKeys').releaseAll()
  expect((await ask(b)).status).toBe(MISDIRECTED)
  await leases.release(pool.grant)
  expect(await (await ask(b)).json()).toEqual({ node: 'b' })
})

it('holds a request that comes while a key is being let go until the workspace is torn down', async () => {
  const a = await node('a', { idleMs: 1_000 })
  const keys = a.ctx.get('ownedKeys')
  const order: string[] = []
  let finish: () => void = () => undefined
  const tearingDown = new Promise<void>(done => { finish = done })
  keys.onGone(async () => {
    order.push('leaving')
    await tearingDown
    order.push('left')
  })
  await ask(a)
  a.clock.at += 1_500
  const ticking = keys.tick()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(order).toEqual(['leaving'])
  const asking = ask(a).then(response => { order.push('served'); return response })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(order).toEqual(['leaving'])
  finish()
  await ticking
  expect(await (await asking).json()).toEqual({ node: 'a' })
  expect(order).toEqual(['leaving', 'left', 'served'])
  expect(keys.keys()).toHaveLength(1)
})

it('keeps the workspace a request names when it shares a claim a daemon started', async () => {
  const a = await node('a')
  const keys = a.ctx.get('ownedKeys')
  const key = ownerKey(new URL('http://x/api/sessions?workspace=/w'), 'acc') ?? ''
  const [daemon, request] = await Promise.all([keys.claim(key), keys.claim(key, '/w')])
  expect(daemon.held && request.held && daemon.entry === request.entry).toBe(true)
  expect(request.held ? request.entry.workspace : undefined).toBe('/w')
})

it('drains: lets quiet keys go at once, keeps a busy one until its work ends, and takes nothing new', async () => {
  const a = await node('a')
  const keys = a.ctx.get('ownedKeys')
  let busy = true
  keys.keepWhile((_key, workspace) => busy && workspace === '/busy')
  expect((await ask(a, 'acc', '/quiet')).status).toBe(200)
  expect((await ask(a, 'acc', '/busy')).status).toBe(200)
  // A daemon's link on a third key does not hold the drain up: its daemon dials again elsewhere.
  let lost = 0
  const held = await keys.hold('device:laptop', () => { lost++ })
  expect(held.held).toBe(true)
  const gone: GoneKey[] = []
  keys.onGone(event => { gone.push(event) })

  await keys.drain()
  expect(keys.keys()).toEqual([ownerKey(new URL('http://x/api/s?workspace=%2Fbusy'), 'acc')])
  expect(lost).toBe(1)
  expect(gone.map(event => event.reason)).toEqual(['released', 'released'])
  const [row] = (await db.query<{ draining: boolean }>(`select draining from lease_node where id = 'a'`)).rows
  expect(row?.draining).toBe(true)
  // Still serves the busy workspace; anything else goes elsewhere.
  expect((await ask(a, 'acc', '/busy')).status).toBe(200)
  expect((await ask(a, 'acc', '/quiet')).status).toBe(MISDIRECTED)
  expect((await ask(a, 'acc', '/new')).status).toBe(MISDIRECTED)
  expect(keys.drained).toBe(false)

  busy = false
  // The workspace's work ended: the next request on it lets it go instead of serving.
  expect((await ask(a, 'acc', '/busy')).status).toBe(MISDIRECTED)
  await keys.tick()
  expect(keys.drained).toBe(true)
  expect((await db.query(`select key from lease where node_id = 'a' and until > now()`)).rows).toEqual([])
})

it('drains past a window watching a workspace, and ends its stream so it reconnects elsewhere', async () => {
  const a = await node('a')
  const keys = a.ctx.get('ownedKeys')
  const watch = await fetch(`${a.base}/api/watch?workspace=%2Fwatched`, { headers: { 'x-account': 'acc', accept: 'text/event-stream' } })
  expect(watch.status).toBe(200)
  const reading = watch.text().then(() => 'ended', () => 'cut')
  expect(keys.keys()).toHaveLength(1)
  await keys.drain()
  expect(keys.drained).toBe(true)
  expect(await reading).toMatch(/ended|cut/)
})
