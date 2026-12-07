import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SessionLog, sessionLockPath } from '@tnega/session'
import { startWebServer } from '@tnega/host'
import { sessionFile } from '@tnega/session-store-jsonl'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function setup(options: { hold?: Promise<void>; reply?: (call: number) => string } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-recovery-web-'))
  cleanup.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const requests: Array<{ messages: Array<{ role: string; content?: string }> }> = []
  const llm = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', async () => {
      if (!body.includes('Name this Session')) {
        requests.push(JSON.parse(body))
        await options.hold
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (options.reply && !body.includes('Name this Session')) return res.end(options.reply(requests.length))
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'picked up' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  await new Promise<void>(resolve => llm.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve, reject) => llm.close(error => error ? reject(error) : resolve())))
  const address = llm.address()
  if (!address || typeof address === 'string') throw new Error('mock address unavailable')
  const configFile = join(workspace, 'config.json')
  await writeFile(configFile, JSON.stringify({ apiKey: 'test', model: 'mock-model', protocol: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1` }))
  const server = await startWebServer({ port: 0, configFile })
  cleanup.push(server.close)
  const call = (path: string, body?: unknown, signal?: AbortSignal) => fetch(`${server.url}${path}?workspace=${encodeURIComponent(workspace)}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: { 'x-tnega-client': '1', 'content-type': 'application/json' },
    ...(signal ? { signal } : {}),
  })
  const { session } = await (await call('/api/sessions', {})).json() as { session: { id: string } }
  return { workspace, requests, call, session }
}

it('reports a crash-cut turn and continues it through a resumed run', async () => {
  const { workspace, requests, call, session } = await setup()

  // A previous process died while read_file was running.
  const log = new SessionLog(sessionFile(workspace, session.id))
  await log.init()
  await log.append('meta', { kind: 'agent', agentId: session.id, mode: 'auto', createdAt: 1 })
  await log.append('turn/start', { turn: 1, input: 'look', reason: 'user' })
  await log.append('step/start', { turn: 1, step: 0 })
  await log.append('user/message', { content: 'look at the readme' })
  await log.append('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'README.md' } }] })
  await log.append('tool/call', { id: 'c1', name: 'read_file', arguments: { path: 'README.md' }, interruption: 'retry' })
  await log.close()

  const detail = await (await call(`/api/sessions/${session.id}`)).json() as { recovery?: { safe: boolean } }
  expect(detail.recovery).toEqual({ safe: true, uncertainCalls: [] })

  const recovered = await call(`/api/sessions/${session.id}/recover`, {})
  expect(await recovered.json()).toEqual({ resumeQueued: true })
  expect(await (await call(`/api/sessions/${session.id}/runs`, { resumeQueued: true })).text()).toContain('picked up')
  const last = requests.at(-1)?.messages
  expect(last?.at(-1)?.content).toContain('The previous run was interrupted')
  expect(last?.some(message => message.role === 'tool' && message.content?.includes('TOOL_OUTCOME_UNKNOWN'))).toBe(true)

  const after = await (await call(`/api/sessions/${session.id}`)).json() as { recovery?: unknown }
  expect(after.recovery).toBeUndefined()
  expect(await (await call(`/api/sessions/${session.id}/recover`, {})).json()).toEqual({ resumeQueued: false })
})

it('admits a resubmitted prompt once', async () => {
  const { requests, call, session } = await setup()
  const submit = () => call(`/api/sessions/${session.id}/runs`, { prompt: 'deploy the site', requestId: 'request-0001' })
  expect(await (await submit()).text()).toContain('picked up')
  await (await submit()).text()
  expect(requests).toHaveLength(1)
  const detail = await (await call(`/api/sessions/${session.id}`)).json() as { events: Array<{ type: string; payload: { content?: string } }> }
  expect(detail.events.filter(event => event.type === 'user/message' && event.payload.content === 'deploy the site')).toHaveLength(1)
})

async function crashCut(workspace: string, id: string): Promise<void> {
  const log = new SessionLog(sessionFile(workspace, id))
  await log.init()
  await log.append('meta', { kind: 'agent', agentId: id, mode: 'auto', createdAt: 1 })
  await log.append('turn/start', { turn: 1, input: 'look', reason: 'user' })
  await log.append('step/start', { turn: 1, step: 0 })
  await log.append('user/message', { content: 'look at the readme' })
  await log.append('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'README.md' } }] })
  await log.append('tool/call', { id: 'c1', name: 'read_file', arguments: { path: 'README.md' }, interruption: 'retry' })
  await log.close()
}

function frameTypes(text: string): string[] {
  return text.split('\n\n').flatMap(frame => frame.split('\n').filter(line => line.startsWith('event: ')).map(line => line.slice(7)))
}

it('picks up a turn its node left unfinished when a cut stream attaches again', async () => {
  const { workspace, requests, call, session } = await setup()
  await crashCut(workspace, session.id)
  const attached = await (await call(`/api/sessions/${session.id}/attach`, {})).text()
  expect(attached).toContain('picked up')
  expect(frameTypes(attached).at(-1)).toBe('done')
  expect(requests.at(-1)?.messages.at(-1)?.content).toContain('The previous run was interrupted')
  // Picked up once: a second attach finds nothing left to do.
  expect(frameTypes(await (await call(`/api/sessions/${session.id}/attach`, {})).text())).toEqual(['done'])
  expect(requests).toHaveLength(1)
})

it('answers an attach 409 while another writer still holds the cut session, then picks it up once it lets go', async () => {
  const { workspace, requests, call, session } = await setup()
  await crashCut(workspace, session.id)
  // The node that stopped still holds the log's lock, as until its lease runs out.
  const lock = sessionLockPath(sessionFile(workspace, session.id))
  await writeFile(lock, JSON.stringify({ pid: 999_999, host: 'stopped-node', token: 'theirs' }))
  const held = await call(`/api/sessions/${session.id}/attach`, {})
  expect(held.status).toBe(409)
  expect(requests).toHaveLength(0)
  await rm(lock)
  const attached = await (await call(`/api/sessions/${session.id}/attach`, {})).text()
  expect(attached).toContain('picked up')
  expect(frameTypes(attached).at(-1)).toBe('done')
})

it('answers an attach with done when nothing is running or left unfinished', async () => {
  const { requests, call, session } = await setup()
  expect(frameTypes(await (await call(`/api/sessions/${session.id}/attach`, {})).text())).toEqual(['done'])
  expect(requests).toHaveLength(0)
})

it('streams the rest of a run in flight to a client that attaches', async () => {
  let release = (): void => undefined
  const hold = new Promise<void>(resolve => { release = resolve })
  const { requests, call, session } = await setup({ hold })
  const first = call(`/api/sessions/${session.id}/runs`, { prompt: 'look around' }).then(response => response.text())
  for (let tries = 0; requests.length === 0 && tries < 200; tries++) await new Promise(resolve => setTimeout(resolve, 20))
  expect(requests).toHaveLength(1)
  const attached = call(`/api/sessions/${session.id}/attach`, {}).then(response => response.text())
  // The attach is in place before the model answers.
  await new Promise(resolve => setTimeout(resolve, 100))
  release()
  const [original, rest] = await Promise.all([first, attached])
  expect(original).toContain('picked up')
  expect(rest).toContain('picked up')
  expect(frameTypes(rest).at(-1)).toBe('done')
  expect(requests).toHaveLength(1)
})

it('shows an attaching client the approval its run still waits for, and takes the answer there', async () => {
  const toolCall = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'note.txt', content: 'hello' }) } }] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`
  const text = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'written' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
  const { workspace, call, session } = await setup({ reply: count => count === 1 ? toolCall : text })
  const firstClient = new AbortController()
  const response = await call(`/api/sessions/${session.id}/runs`, { prompt: 'write a note' }, firstClient.signal)
  const reader = response.body?.getReader()
  let seen = ''
  while (reader && !seen.includes('approval/request')) {
    const { done, value } = await reader.read()
    if (done) break
    seen += new TextDecoder().decode(value)
  }
  const approvalId = /"id":"([^"]+)"/.exec(seen.slice(seen.indexOf('event: approval/request')))?.[1]
  expect(approvalId).toBeDefined()
  // The client that started the run goes away; another attaches.
  firstClient.abort()
  await new Promise(resolve => setTimeout(resolve, 100))
  const attached = await call(`/api/sessions/${session.id}/attach`, {})
  const rest = attached.body?.getReader()
  let later = ''
  while (rest && !later.includes('approval/request')) {
    const { done, value } = await rest.read()
    if (done) break
    later += new TextDecoder().decode(value)
  }
  expect(later).toContain(approvalId)
  const decided = await call(`/api/sessions/${session.id}/approvals/${approvalId}`, { allow: true })
  expect(decided.status).toBe(200)
  while (rest) {
    const { done, value } = await rest.read()
    if (done) break
    later += new TextDecoder().decode(value)
  }
  expect(frameTypes(later).at(-1)).toBe('done')
  expect(later).toContain('written')
  expect(await readFile(join(workspace, 'note.txt'), 'utf8')).toBe('hello')
})
