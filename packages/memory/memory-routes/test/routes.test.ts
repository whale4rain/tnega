import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import type { MemoryHistoryEntry } from '@tnega/memory'
import { memoryLocal } from '@tnega/memory-local'
import { webServer } from '@tnega/web-kit'
import { memoryRoutes, type MemoryFileView, type MemoryScopeView } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve() {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-memory-routes-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'ws')
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(memoryRoutes, {
    openMemory: async (path: string) => {
      const scope = new Context()
      await scope.plugin(memoryLocal, { cwd: path, globalFile: join(dir, 'home', 'MEMORY.md') })
      return { memory: scope.get('memory'), dispose: () => scope.fiber.dispose() }
    },
  })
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
  const call = async (method: string, path: string, body?: unknown) => {
    const sep = path.includes('?') ? '&' : '?'
    const response = await fetch(`${base}${path}${sep}workspace=${encodeURIComponent(workspace)}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  return { call }
}

it('lists, writes, reads, deletes and restores memory files as the user', async () => {
  const { call } = await serve()
  expect((await call('PUT', '/api/memory/file', { scope: 'workspace', path: 'conventions.md', description: 'Read before running commands', body: '- Use pnpm' })).status).toBe(200)
  const listed = (await call('GET', '/api/memory')).body.scopes as MemoryScopeView[]
  expect(listed.map(scope => scope.scope)).toEqual(['user', 'workspace'])
  expect(listed[1]!.files).toMatchObject([{ path: 'conventions.md', description: 'Read before running commands' }])

  const file = (await call('GET', '/api/memory/file?scope=workspace&path=conventions.md')).body as unknown as MemoryFileView
  expect(file).toMatchObject({ scope: 'workspace', path: 'conventions.md', description: 'Read before running commands', body: '- Use pnpm\n' })

  expect((await call('DELETE', '/api/memory/file?scope=workspace&path=conventions.md')).status).toBe(200)
  expect((await call('GET', '/api/memory/file?scope=workspace&path=conventions.md')).status).toBe(404)

  const entries = (await call('GET', '/api/memory/history?scope=workspace&path=conventions.md')).body.entries as MemoryHistoryEntry[]
  expect(entries.map(entry => [entry.op, entry.by])).toEqual([['delete', 'user'], ['create', 'user']])
  const version = await call('GET', `/api/memory/version?scope=workspace&path=conventions.md&at=${encodeURIComponent(entries[0]!.at)}`)
  expect(String(version.body.text)).toContain('- Use pnpm')
  expect((await call('POST', '/api/memory/restore', { scope: 'workspace', path: 'conventions.md', at: entries[0]!.at })).status).toBe(200)
  expect((await call('GET', '/api/memory/file?scope=workspace&path=conventions.md')).status).toBe(200)
})

it('answers bad input with a 400 and reports the queued candidates', async () => {
  const { call } = await serve()
  expect((await call('PUT', '/api/memory/file', { scope: 'team', path: 'a.md', body: 'x' })).status).toBe(400)
  expect((await call('PUT', '/api/memory/file', { scope: 'workspace', path: '../a.md', description: 'A', body: 'x' })).status).toBe(400)
  expect((await call('PUT', '/api/memory/file', { scope: 'workspace', path: 'a.md', body: 'no description' })).status).toBe(400)
  expect((await call('GET', '/api/memory/candidates')).body).toEqual({ candidates: [] })
  expect((await call('DELETE', '/api/memory/candidates', { ids: ['nope'] })).status).toBe(200)
})
