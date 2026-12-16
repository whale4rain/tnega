import { createServer, IncomingMessage, type Server } from 'node:http'
import { Socket } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { speechDeepSeek } from '@tnega/speech-deepseek'
import { webServer } from '@tnega/web-kit'
import { speechRoutes } from '../src/index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function serve(key: string | undefined, upstream: () => Response = () => Response.json({ text: 'hi', duration_ms: 900 })): Promise<{ url: string; ctx: Context; calls: number[]; routes: { dispose: () => Promise<unknown> } }> {
  const calls: number[] = []
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(speechDeepSeek, {
    apiKey: () => key,
    fetch: async () => { calls.push(1); return upstream() },
  })
  const routes = await ctx.plugin(speechRoutes)
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const match = ctx.webServer.match(req.method ?? 'GET', url.pathname)
    if (match.kind !== 'route') { res.statusCode = 404; res.end(); return }
    void match.handler(req, res, url)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await ctx.fiber.dispose()
  })
  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : 0
  return { url: `http://127.0.0.1:${port}`, ctx, calls, routes }
}

const wav = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0])

describe('speech routes', () => {
  it('announces the speech feature and reports the recognizer', async () => {
    const { url, ctx } = await serve('sk')
    expect(await ctx.webServer.features(new IncomingMessage(new Socket()))).toMatchObject({ speech: true })
    const status = await (await fetch(`${url}/api/speech`)).json()
    expect(status).toMatchObject({ provider: 'deepseek', ready: true, limits: { maxSeconds: 120 } })
  })

  it('transcribes a raw recording body', async () => {
    const { url } = await serve('sk')
    const response = await fetch(`${url}/api/speech/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ text: 'hi', durationMs: 900 })
  })

  it('answers a refusal with its code so the client can say what to do', async () => {
    const { url, calls } = await serve(undefined)
    const response = await fetch(`${url}/api/speech/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'no-key' })
    expect(calls).toHaveLength(0)
  })

  it('maps an upstream rate limit to 429', async () => {
    const { url } = await serve('sk', () => Response.json({}, { status: 429 }))
    const response = await fetch(`${url}/api/speech/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav })
    expect(response.status).toBe(429)
    expect(await response.json()).toMatchObject({ code: 'busy' })
  })

  it('removes its routes and feature on dispose', async () => {
    const { ctx, routes } = await serve('sk')
    await routes.dispose()
    expect(ctx.webServer.match('GET', '/api/speech').kind).not.toBe('route')
    expect(await ctx.webServer.features(new IncomingMessage(new Socket()))).not.toHaveProperty('speech')
  })
})

describe('speaking route', () => {
  it('streams PCM with its rate', async () => {
    const ctx = new Context()
    await ctx.plugin(webServer)
    await ctx.plugin(speechDeepSeek, { apiKey: () => 'sk', fetch: async () => new Response(new Uint8Array([9, 8, 7, 6])) })
    await ctx.plugin(speechRoutes)
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://local')
      const match = ctx.webServer.match(req.method ?? 'GET', url.pathname)
      if (match.kind !== 'route') { res.statusCode = 404; res.end(); return }
      void match.handler(req, res, url)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => {
      await new Promise<void>(resolve => server.close(() => resolve()))
      await ctx.fiber.dispose()
    })
    const address = server.address()
    const base = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`
    const response = await fetch(`${base}/api/speech/speak`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hi.' }) })
    expect(response.headers.get('content-type')).toBe('audio/pcm')
    expect(response.headers.get('x-sample-rate')).toBe('24000')
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([9, 8, 7, 6])
    const empty = await fetch(`${base}/api/speech/speak`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: ' ' }) })
    expect(empty.status).toBe(400)
  })
})
