import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { githubPulls } from '@tnega/pulls-github'
import { webServer } from '@tnega/web-kit'
import { NO_TOKEN, pullsRoutes } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

async function serve(token: string | undefined) {
  const seen: Array<{ path: string; body: unknown }> = []
  const fetcher: typeof fetch = async (input, init) => {
    seen.push({ path: String(input), body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    return new Response('{}', { status: 200 })
  }
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(githubPulls, { fetch: fetcher })
  await ctx.plugin(pullsRoutes, { token: async () => token })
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
    const response = await fetch(`${base}${path}${sep}workspace=%2Fw`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  return { call, seen }
}

it('asks for a GitHub key before doing anything without returning 401', async () => {
  const { call, seen } = await serve(undefined)
  const answer = await call('GET', '/api/pulls')
  expect(answer.status).toBe(412)
  expect(answer.body.error).toBe(NO_TOKEN)
  expect(seen).toHaveLength(0)
})

it('checks the link and the choices before calling GitHub', async () => {
  const { call, seen } = await serve('t')
  expect((await call('POST', '/api/pulls/merge', { url: 'https://example.com/1' })).status).toBe(400)
  expect((await call('POST', '/api/pulls/merge', { url: 'https://github.com/a/b/pull/1', method: 'fast' })).status).toBe(400)
  expect((await call('POST', '/api/pulls/review', { url: 'https://github.com/a/b/pull/1', verdict: 'lgtm' })).status).toBe(400)
  expect((await call('POST', '/api/pulls/review', { url: 'https://github.com/a/b/pull/1', verdict: 'request-changes', body: '', comments: [] })).status).toBe(400)
  expect((await call('POST', '/api/pulls/review', { url: 'https://github.com/a/b/pull/1', verdict: 'comment', comments: [{ path: 'a.ts', line: 0, body: 'x' }] })).status).toBe(400)
  expect((await call('POST', '/api/pulls/reply', { url: 'https://github.com/a/b/pull/1', commentId: 0, body: 'x' })).status).toBe(400)
  expect((await call('POST', '/api/pulls/reply', { url: 'https://github.com/a/b/pull/1', commentId: 1.5, body: 'x' })).status).toBe(400)
  expect(seen).toHaveLength(0)
  expect((await call('POST', '/api/pulls/merge', { url: 'https://github.com/a/b/pull/1' })).status).toBe(200)
  expect(seen[0]).toMatchObject({ path: 'https://api.github.com/repos/a/b/pulls/1/merge', body: { merge_method: 'squash' } })
})
