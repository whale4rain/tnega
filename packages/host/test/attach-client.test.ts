import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createClient } from '@tnega/client'
import { SessionLog } from '@tnega/session'
import { sessionFile } from '@tnega/session-store-jsonl'
import { startWebServer } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

/** The client's own `attachRun` against a real server: the request passes the server's API checks. */
it('picks up a cut turn through the client\'s attachRun', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-attach-client-'))
  cleanup.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const llm = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'picked up' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>(resolve => llm.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>(resolve => llm.close(() => resolve())))
  const address = llm.address()
  if (!address || typeof address === 'string') throw new Error('mock address unavailable')
  const configFile = join(workspace, 'config.json')
  await writeFile(configFile, JSON.stringify({ apiKey: 'test', model: 'mock-model', protocol: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1` }))
  const server = await startWebServer({ port: 0, configFile, browser: false })
  cleanup.push(server.close)
  const client = createClient({ baseUrl: server.url })
  const { session: { id } } = await client.api.createSession(workspace, {})

  // The node that ran it stopped while read_file was running.
  const log = new SessionLog(sessionFile(workspace, id))
  await log.init()
  await log.append('meta', { kind: 'agent', agentId: id, mode: 'auto', createdAt: 1 })
  await log.append('turn/start', { turn: 1, input: 'look', reason: 'user' })
  await log.append('step/start', { turn: 1, step: 0 })
  await log.append('user/message', { content: 'look at the readme' })
  await log.append('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'README.md' } }] })
  await log.append('tool/call', { id: 'c1', name: 'read_file', arguments: { path: 'README.md' }, interruption: 'retry' })
  await log.close()

  const frames: string[] = []
  await client.attachRun(workspace, id, event => { frames.push(event.type) }, AbortSignal.timeout(10_000))
  expect(frames).toContain('message_delta')
  expect(frames.at(-1)).toBe('done')
})
