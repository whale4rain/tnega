import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { webServer } from '@tnega/web-kit'
import { daemonRoutes } from '../src/index.js'

const MACHINE_ROUTES: Array<[string, string]> = [
  ['GET', '/api/files/tree'],
  ['GET', '/api/files/text'],
  ['POST', '/api/files/upload'],
  ['POST', '/api/folder-picker'],
  ['GET', '/api/sandbox/setup'],
  ['GET', '/api/computer/setup'],
  ['GET', '/api/browser/state'],
  ['POST', '/api/terminals'],
  ['GET', '/api/folders'],
  ['POST', '/api/folders'],
]

describe('daemon routes', () => {
  it('serves the machine-side routes and takes them all away on dispose', async () => {
    const root = new Context()
    await root.plugin(webServer)
    const web = root.get('webServer')
    const fiber = root.plugin(daemonRoutes, {})
    await fiber
    for (const [method, path] of MACHINE_ROUTES) {
      expect(web.match(method, path).kind, `${method} ${path}`).toBe('route')
    }
    expect(root.get('fs', false)).toBeDefined()
    await fiber.dispose()
    for (const [method, path] of MACHINE_ROUTES) {
      expect(web.match(method, path).kind, `${method} ${path}`).toBe('not-found')
    }
    expect(root.get('fs', false)).toBeUndefined()
  })
})

/** A real loopback server over the routes; `x-test-role` plays a signed-in person on a server. */
async function serve(config: Parameters<typeof daemonRoutes.apply>[1] = {}) {
  const root = new Context()
  await root.plugin(webServer)
  const web = root.get('webServer')
  web.registerGuard((req, _res, url) => {
    const role = req.headers['x-test-role']
    if (url.pathname.startsWith('/api/') && typeof role === 'string') web.attributes(req).principal = { accountId: role, login: role, role }
    return false
  })
  await root.plugin(daemonRoutes, config)
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (await web.guard(req, res, url)) return
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route') await match.handler(req, res, url)
      else { res.writeHead(404); res.end() }
    })()
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`
  return {
    web,
    call: async (method: string, path: string, options: { role?: string; body?: unknown } = {}) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(options.role ? { 'x-test-role': options.role } : {}) },
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      })
      return { status: response.status, body: await response.json().catch(() => undefined) as unknown }
    },
    close: async () => {
      await new Promise<void>(done => server.close(() => done()))
      await root.fiber.dispose()
    },
  }
}

describe('machine features', () => {
  it('offers the folder dialog, folders and a terminal to someone at this computer', async () => {
    const host = await serve()
    try {
      const req = new IncomingMessage(new Socket())
      Object.defineProperty(req.socket, 'remoteAddress', { value: '127.0.0.1' })
      expect(await host.web.features(req)).toMatchObject({ folderPicker: true, folderList: true, terminal: true, browser: false })
    } finally {
      await host.close()
    }
  })

  it('never opens a folder dialog for a signed-in person, even through a proxy on the same machine', async () => {
    const host = await serve()
    try {
      expect(await host.call('POST', '/api/folder-picker', { role: 'owner', body: {} })).toMatchObject({ status: 403 })
    } finally {
      await host.close()
    }
  })

  it('refuses the terminal and browser to whoever machineTools says no to', async () => {
    const host = await serve({ machineTools: req => req.headers['x-test-role'] === 'owner' })
    try {
      expect((await host.call('POST', '/api/terminals?workspace=/tmp', { role: 'member', body: {} })).status).toBe(403)
      expect((await host.call('GET', '/api/terminals', { role: 'member' })).status).toBe(403)
      expect(await host.call('GET', '/api/browser', { role: 'member' })).toEqual({ status: 200, body: { available: false, tabs: [] } })
      expect((await host.call('GET', '/api/terminals', { role: 'owner' })).status).toBe(200)
    } finally {
      await host.close()
    }
  })
})

describe('folder list', () => {
  it('lists child folders without hidden ones, makes a new folder, and refuses a bad name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tnega-folders-'))
    const host = await serve()
    try {
      await mkdir(join(dir, 'beta'))
      await mkdir(join(dir, 'Alpha'))
      await mkdir(join(dir, '.hidden'))
      await writeFile(join(dir, 'file.txt'), 'x')
      const listed = await host.call('GET', `/api/folders?workspace=${encodeURIComponent(dir)}`)
      expect(listed).toEqual({
        status: 200,
        body: { path: dir, parent: dirname(dir), folders: [{ name: 'Alpha', path: join(dir, 'Alpha') }, { name: 'beta', path: join(dir, 'beta') }] },
      })
      const made = await host.call('POST', `/api/folders?workspace=${encodeURIComponent(dir)}`, { body: { name: 'new-app' } })
      expect(made).toEqual({ status: 200, body: { path: join(dir, 'new-app') } })
      expect((await host.call('POST', `/api/folders?workspace=${encodeURIComponent(dir)}`, { body: { name: 'new-app' } })).status).toBe(409)
      expect((await host.call('POST', `/api/folders?workspace=${encodeURIComponent(dir)}`, { body: { name: '../out' } })).status).toBe(400)
      expect((await host.call('GET', '/api/folders?workspace=relative/path')).status).toBe(400)
      expect((await host.call('GET', `/api/folders?workspace=${encodeURIComponent(join(dir, 'missing'))}`)).status).toBe(404)
      // A signed-in person always names the folder: their own is the only start a server allows.
      expect((await host.call('GET', '/api/folders', { role: 'member' })).status).toBe(400)
    } finally {
      await host.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
