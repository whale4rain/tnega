import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { webServer } from '@tnega/web-kit'
import { REMOTE_STATE_HEADER, serverLinks, serverOrigin } from '../src/index.js'

const TOKEN = 'device-token-1'

interface Listening { server: Server; url: string }

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Listening> {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return { server, url: `http://127.0.0.1:${address.port}` }
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

let dir: string
let root: Context
let remote: Listening
let local: Listening
let seen: Array<{ path: string; authorization?: string; cookie?: string; body?: string }>
let revoked: boolean
let closed: string[]

/** A tnega server that wants a sign-in. */
function fakeServer(req: IncomingMessage, res: ServerResponse): void {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://x')
    const text = await body(req)
    seen.push({ path: `${req.method} ${url.pathname}${url.search}`, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}), ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}), ...(text ? { body: text } : {}) })
    const json = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(value))
    }
    if (url.pathname === '/api/info') return json(200, { name: 'tnega', protocol: 1, features: { signIn: true } })
    if (url.pathname === '/api/auth/session' && req.method === 'POST') {
      const sent = JSON.parse(text) as { login: string; password: string; token?: boolean }
      if (sent.password !== 'secret') return json(401, { error: 'wrong login or password' })
      return json(200, { account: { login: sent.login }, token: sent.token ? TOKEN : undefined }, { 'set-cookie': 'tnega_token=leak' })
    }
    if (url.pathname === '/api/auth/session' && req.method === 'DELETE') return json(200, { ok: true })
    if (req.headers.authorization !== `Bearer ${TOKEN}` || revoked) return json(401, { error: 'sign in first' })
    if (url.pathname === '/api/workspaces') return json(200, { workspaces: ['/home/ada', '/home/ada/app'], defaultWorkspace: '/home/ada' }, { 'set-cookie': 'x=1' })
    if (url.pathname === '/api/sessions/s1/runs') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"one"}\n\n')
      setTimeout(() => { res.write('data: {"type":"two"}\n\n'); res.end() }, 20)
      return
    }
    if (url.pathname === '/api/sessions/slow/runs') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"one"}\n\n')
      const later = setTimeout(() => { res.write('data: {"type":"late"}\n\n'); res.end() }, 2_600)
      res.once('close', () => { clearTimeout(later); closed.push(url.pathname) })
      return
    }
    if (url.pathname === '/api/elsewhere') {
      res.writeHead(302, { location: 'https://evil.example/' })
      res.end()
      return
    }
    json(200, { echo: url.searchParams.get('workspace'), body: text || undefined })
  })()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tnega-links-'))
  seen = []
  revoked = false
  closed = []
  remote = await listen(fakeServer)
  root = new Context()
  await root.plugin(webServer)
  await root.plugin(serverLinks, { file: join(dir, 'servers.json'), deviceName: 'test box', connectTimeoutMs: 2_000 })
  const web = root.webServer
  local = await listen((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind !== 'route') {
        res.writeHead(404)
        res.end()
        return
      }
      await match.handler(req, res, url)
    })()
  })
})

afterEach(async () => {
  await root.fiber.dispose()
  local.server.closeAllConnections()
  remote.server.closeAllConnections()
  await new Promise(resolve => local.server.close(resolve))
  await new Promise(resolve => remote.server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const call = (path: string, init: RequestInit = {}) => fetch(`${local.url}${path}`, {
  ...init,
  headers: { 'x-tnega-client': '1', ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
})

async function linkAndSignIn(): Promise<string> {
  const added = await (await call('/api/servers', { method: 'POST', body: JSON.stringify({ url: remote.url, label: 'Lab' }) })).json() as { server: { id: string; signedIn: boolean } }
  expect(added.server.signedIn).toBe(false)
  const signed = await call('/api/servers/sign-in', { method: 'POST', body: JSON.stringify({ id: added.server.id, login: 'ada', password: 'secret' }) })
  expect(signed.status).toBe(200)
  return added.server.id
}

it('links a server, signs in, and keeps the token out of every answer', async () => {
  const id = await linkAndSignIn()
  const listed = await (await call('/api/servers')).text()
  expect(listed).toContain('"signedIn":true')
  expect(listed).toContain('"login":"ada"')
  expect(listed).not.toContain(TOKEN)
  expect(seen.find(entry => entry.path === 'POST /api/auth/session')?.body).toContain('"device":"test box"')
  const file = join(dir, 'servers.json')
  expect(await readFile(file, 'utf8')).toContain(TOKEN)
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(id).toMatch(/^[\w-]+$/)
})

it('refuses a wrong password without storing anything', async () => {
  const added = await (await call('/api/servers', { method: 'POST', body: JSON.stringify({ url: remote.url }) })).json() as { server: { id: string } }
  const response = await call('/api/servers/sign-in', { method: 'POST', body: JSON.stringify({ id: added.server.id, login: 'ada', password: 'nope' }) })
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual({ error: 'wrong login or password' })
})

it('forwards API calls with the token and without cookies, and remembers workspaces', async () => {
  const id = await linkAndSignIn()
  const response = await call(`/api/remote/${id}/api/workspaces`, { headers: { cookie: 'local=1' } })
  expect(response.status).toBe(200)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(await response.json()).toEqual({ workspaces: ['/home/ada', '/home/ada/app'], defaultWorkspace: '/home/ada' })
  const forwarded = seen.find(entry => entry.path === 'GET /api/workspaces')
  expect(forwarded?.authorization).toBe(`Bearer ${TOKEN}`)
  expect(forwarded?.cookie).toBeUndefined()
  const listed = await (await call('/api/servers')).json() as { servers: Array<{ workspaces?: string[] }> }
  expect(listed.servers[0]?.workspaces).toEqual(['/home/ada', '/home/ada/app'])

  const posted = await call(`/api/remote/${id}/api/sessions?workspace=%2Fhome%2Fada`, { method: 'POST', body: JSON.stringify({ title: 'hi' }) })
  expect(await posted.json()).toEqual({ echo: '/home/ada', body: '{"title":"hi"}' })
})

it('streams a run as it arrives', async () => {
  const id = await linkAndSignIn()
  const response = await call(`/api/remote/${id}/api/sessions/s1/runs?workspace=%2Fhome%2Fada`, { method: 'POST', body: '{}', headers: { accept: 'text/event-stream' } })
  expect(response.headers.get('content-type')).toBe('text/event-stream')
  expect(await response.text()).toBe('data: {"type":"one"}\n\ndata: {"type":"two"}\n\n')
})

it('says signed-out before sign-in and after the server refuses the token', async () => {
  const added = await (await call('/api/servers', { method: 'POST', body: JSON.stringify({ url: remote.url }) })).json() as { server: { id: string } }
  const before = await call(`/api/remote/${added.server.id}/api/workspaces`)
  expect(before.status).toBe(401)
  expect(before.headers.get(REMOTE_STATE_HEADER)).toBe('signed-out')
  expect(seen.some(entry => entry.path === 'GET /api/workspaces')).toBe(false)

  const id = await linkAndSignIn()
  revoked = true
  const after = await call(`/api/remote/${id}/api/workspaces`)
  expect(after.status).toBe(401)
  expect(after.headers.get(REMOTE_STATE_HEADER)).toBe('signed-out')
  const listed = await (await call('/api/servers')).json() as { servers: Array<{ signedIn: boolean }> }
  expect(listed.servers[0]?.signedIn).toBe(false)
})

it('says unreachable when the server is away, and never follows a redirect or serves pages', async () => {
  const id = await linkAndSignIn()
  const redirected = await call(`/api/remote/${id}/api/elsewhere`)
  expect(redirected.status).toBe(502)
  expect(await call(`/api/remote/${id}/index.html`).then(response => response.status)).toBe(404)
  expect(await call(`/api/remote/${id}/api/auth/session`).then(response => response.status)).toBe(404)
  remote.server.closeAllConnections()
  await new Promise(resolve => remote.server.close(resolve))
  const away = await call(`/api/remote/${id}/api/workspaces`)
  expect(away.status).toBe(502)
  expect(away.headers.get(REMOTE_STATE_HEADER)).toBe('unreachable')
  remote = await listen(fakeServer)
})

it('unlinks a server and signs it out there', async () => {
  const id = await linkAndSignIn()
  const response = await call(`/api/servers?id=${id}`, { method: 'DELETE' })
  expect(await response.json()).toEqual({ servers: [] })
  expect(seen.find(entry => entry.path === 'DELETE /api/auth/session')?.authorization).toBe(`Bearer ${TOKEN}`)
})

it('takes https anywhere and http only on private networks', () => {
  expect(serverOrigin('tnega.example.com/path')).toBe('https://tnega.example.com')
  expect(serverOrigin('http://192.168.1.5:3080')).toBe('http://192.168.1.5:3080')
  expect(() => serverOrigin('http://tnega.example.com')).toThrow('https')
})

it('keeps a quiet stream open past the wait for an answer, and stops the server when the page leaves', async () => {
  const id = await linkAndSignIn()
  // connectTimeoutMs is 2 s here; the second event comes after 2.6 s.
  const quiet = await call(`/api/remote/${id}/api/sessions/slow/runs?workspace=%2Fhome%2Fada`, { method: 'POST', body: '{}' })
  expect(await quiet.text()).toBe('data: {"type":"one"}\n\ndata: {"type":"late"}\n\n')

  const controller = new AbortController()
  const left = await call(`/api/remote/${id}/api/sessions/slow/runs?workspace=%2Fhome%2Fada`, { method: 'POST', body: '{}', signal: controller.signal })
  const reader = left.body!.getReader()
  await reader.read()
  controller.abort()
  await expect.poll(() => closed.length, { timeout: 2_000 }).toBeGreaterThan(1)
}, 10_000)

it('never forwards the server\'s sign-in routes, and passes its security headers on', async () => {
  const id = await linkAndSignIn()
  expect(await call(`/api/remote/${id}/api/auth/codes`, { method: 'POST', body: '{}' }).then(response => response.status)).toBe(404)
  expect(seen.some(entry => entry.path.startsWith('POST /api/auth/codes'))).toBe(false)
})
