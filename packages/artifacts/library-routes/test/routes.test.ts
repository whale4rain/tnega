import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { libraryLocal } from '@tnega/library-local'
import { webServer } from '@tnega/web-kit'
import { libraryRoutes } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step() })

async function serve() {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-library-routes-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(libraryRoutes, {
    openLibrary: async (workspace: string) => {
      const scope = new Context()
      await scope.plugin(libraryLocal, { root: join(dir, encodeURIComponent(workspace)) })
      return { library: scope.library, dispose: () => scope.fiber.dispose() }
    },
  })
  const seed = new Context()
  await seed.plugin(libraryLocal, { root: join(dir, encodeURIComponent('/w')) })
  cleanup.push(() => seed.fiber.dispose())
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const match = ctx.webServer.match(req.method ?? 'GET', url.pathname)
    if (match.kind !== 'route') { res.statusCode = 404; res.end(); return }
    void match.handler(req, res, url)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await ctx.fiber.dispose()
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = (method: string, path: string, body?: unknown) => fetch(`${base}${path}${path.includes('?') ? '&' : '?'}workspace=%2Fw`, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  })
  return { call, library: seed.library }
}

it('lists artifacts, serves a version’s bytes sandboxed, and restores', async () => {
  const { call, library } = await serve()
  const { artifact } = await library.publish({ title: 'Page', content: '<p>one</p>', mediaType: 'text/html' })
  await library.publish({ title: 'Page', content: '<p>two</p>', mediaType: 'text/html', artifactId: artifact.id })
  const listed = await (await call('GET', '/api/artifacts')).json() as { artifacts: Array<{ title: string }> }
  expect(listed.artifacts.map(each => each.title)).toEqual(['Page'])
  const old = await call('GET', `/api/artifacts/content?id=${artifact.id}&version=1`)
  expect(old.headers.get('content-type')).toBe('text/html')
  expect(old.headers.get('content-security-policy')).toContain('sandbox')
  expect(await old.text()).toBe('<p>one</p>')
  const restored = await (await call('POST', '/api/artifacts/restore', { id: artifact.id, version: 1 })).json() as { version: unknown }
  expect(restored.version).toMatchObject({ version: 3, by: 'user' })
  expect((await call('GET', '/api/artifacts/item?id=nope')).status).toBe(404)
  expect((await call('POST', '/api/artifacts/restore', { id: artifact.id, version: 0 })).status).toBe(400)
})
