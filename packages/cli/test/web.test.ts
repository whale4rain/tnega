import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startWebServer, type WebServer } from '@tnega/host'
import { SessionLog, deriveSurfaceMessages } from '@tnega/session'
import { sessionFile } from '@tnega/session-store-jsonl'

const dirs: string[] = []
const servers: WebServer[] = []
const mockServers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  await Promise.all(mockServers.splice(0).map(server => server.close()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

interface MockUsage {
  prompt_tokens: number
  completion_tokens: number
  prompt_cache_hit_tokens?: number
}

async function startMockLlm(
  content: string,
  delayMs = 0,
  usage?: MockUsage,
): Promise<{
  url: string
  close: () => Promise<void>
  requestCount: () => number
  bodies: () => Array<{ stream?: boolean; messages?: Array<{ role: string; content?: string }> }>
  /** Raw multipart bodies posted to the Files API, one per uploaded image. */
  uploads: () => string[]
}> {
  let count = 0
  const recorded: Array<{ stream?: boolean; messages?: Array<{ role: string; content?: string }> }> = []
  const uploaded: string[] = []
  const chunks = [
    {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    },
    {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    },
  ]
  // A streamed reply only carries usage when the caller asked for it, which is
  // exactly what the adapter does; the mock mirrors that so the test exercises
  // the real wire shape rather than a convenient one.
  const streamChunks = usage
    ? [...chunks, {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
      choices: [],
      usage,
    }]
    : chunks
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => {
      body += String(chunk)
    })
    req.on('end', () => {
      if (req.url?.endsWith('/files')) {
        // Images travel as Files API references, so the adapter uploads first and
        // the completion request only carries the file id.
        uploaded.push(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: `file-mock-${uploaded.length}`, object: 'file' }))
        return
      }
      if (body.includes('Name this Session from the first user intent.')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Mock session title' }, finish_reason: 'stop' }] }))
        return
      }
      count += 1
      if (typeof body !== 'string') {
        res.writeHead(400)
        res.end('body required')
        return
      }
      const parsed = JSON.parse(body) as { stream?: boolean; messages?: Array<{ role: string; content?: string }> }
      recorded.push(parsed)
      const respond = (): void => {
        if (parsed.stream !== true) {
          res.writeHead(200, {
            'content-type': 'application/json',
          })
          res.end(JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'mock-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content },
                finish_reason: 'stop',
              },
            ],
            ...(usage ? { usage } : {}),
          }))
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        })
        for (const chunk of streamChunks) {
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        }
        res.end()
      }
      if (delayMs > 0) {
        const timer = setTimeout(respond, delayMs)
        res.on('close', () => clearTimeout(timer))
      } else {
        respond()
      }
    })
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('mock server has no address')
  const url = `http://127.0.0.1:${address.port}/v1`
  const entry = {
    url,
    requestCount: () => count,
    bodies: () => recorded,
    uploads: () => uploaded,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    }),
  }
  mockServers.push(entry)
  return entry
}

function apiFetch(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('x-tnega-client', '1')
  if (init.body && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  return fetch(`${base}${path}`, { ...init, headers })
}

function isMessageEvent(event: { type: string }): boolean {
  return event.type === 'user/message'
    || event.type === 'assistant/message'
}

interface SessionDetailForTest {
  running: boolean
  events: Array<{
    type: string
    payload: {
      role?: string
      content?: string
      finishReason?: string
      cancelCause?: unknown
    }
  }>
}

async function waitForSession(
  base: string,
  workspace: string,
  id: string,
  predicate: (detail: SessionDetailForTest) => boolean,
  timeoutMs = 4000,
): Promise<SessionDetailForTest> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const response = await apiFetch(
      base,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    )
    const detail = await response.json() as SessionDetailForTest
    if (predicate(detail)) return detail
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('timed out waiting for session state')
}

describe('web server', () => {
  it('enforces client header and serves config without leaking the key', async () => {
    const dir = await tempDir('tnega-web-guard-')
    const configFile = join(dir, 'config.json')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const forbidden = await fetch(`${server.url}/api/health`)
    expect(forbidden.status).toBe(403)

    const response = await apiFetch(server.url, '/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        apiKey: 'secret-key',
        baseUrl: 'https://example.test/v1',
        model: 'deepseek-v4-pro',
        temperature: 0.4,
      }),
    })
    expect(response.status).toBe(200)
    const body = await response.json() as Record<string, unknown>
    expect(body.apiKeySet).toBe(true)
    expect(JSON.stringify(body)).not.toContain('secret-key')
    const effective = body.effective as Record<string, unknown>
    expect(effective.model).toBe('deepseek-v4-pro')
    expect(effective.temperature).toBe(0.4)
  })

  it('adds workspaces and manages sessions with rename and fork', async () => {
    const dir = await tempDir('tnega-web-store-')
    const workspace = await mkdir(dir, 'workspace')
    vi.stubEnv('TNEGA_HOME', join(dir, 'home'))
    const configFile = join(dir, 'config.json')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const add = await apiFetch(server.url, '/api/workspaces', {
      method: 'POST',
      body: JSON.stringify({ path: workspace }),
    })
    expect(add.status).toBe(200)
    const workspaces = await apiFetch(server.url, '/api/workspaces').then(r => r.json())
    expect(workspaces).toMatchObject({ workspaces: [workspace] })
    // Sessions without a chosen folder start in a scratch folder inside the tnega home.
    expect(workspaces).toMatchObject({ defaultWorkspace: join(dir, 'home', 'scratch') })
    vi.unstubAllEnvs()

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ title: 'first' }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const renamed = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ title: 'renamed' }),
      },
    ).then(r => r.json()) as { summary: { title: string } }
    expect(renamed.summary.title).toBe('renamed')

    const permission = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ permission: 'workspace-write' }),
      },
    ).then(r => r.json()) as { summary: { permission?: string } }
    expect(permission.summary.permission).toBe('workspace-write')

    const fork = await apiFetch(
      server.url,
      `/api/sessions/${id}/fork?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string; title: string } }
    expect(fork.session.id).not.toBe(id)
    expect(fork.session.title).toBe('renamed fork')

    // Message search has its own route, not mistaken for a session id.
    const search = await apiFetch(
      server.url,
      `/api/sessions/search?workspace=${encodeURIComponent(workspace)}&q=hello`,
    )
    expect(search.status).toBe(200)
    expect(await search.json()).toEqual({ workspace, hits: [] })

    const removed = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
      { method: 'DELETE' },
    )
    expect(removed.status).toBe(204)

    const list = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as { sessions: Array<{ id: string }> }
    expect(list.sessions.map(session => session.id)).toEqual([fork.session.id])
  })

  it('tells the model when the permission level changes, once per change', async () => {
    const dir = await tempDir('tnega-web-permission-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: JSON.stringify({ title: 'permission' }) },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const notices = async (): Promise<string[]> => (await readFile(sessionFile(workspace, id), 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { type: string; payload: { content?: string } })
      .filter(event => event.type === 'system/message')
      .map(event => event.payload.content ?? '')
    const patch = (permission: string) => apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
      { method: 'PATCH', body: JSON.stringify({ permission }) },
    )

    // A session says nothing about its level until the level changes.
    expect(await notices()).toEqual([])

    expect((await patch('workspace-write')).status).toBe(200)
    expect(await notices()).toHaveLength(1)
    expect((await notices())[0]).toContain('workspace-write')

    // Choosing the level already in force is not a change: no second notice.
    expect((await patch('workspace-write')).status).toBe(200)
    expect(await notices()).toHaveLength(1)

    expect((await patch('read-only')).status).toBe(200)
    expect(await notices()).toHaveLength(2)
    expect((await notices())[1]).toContain('read-only')

    // The notice is durable model context: the model surface every later request
    // derives from carries it. The client timeline has no case for system
    // messages, so readers never see it as a chat bubble.
    const log = new SessionLog(sessionFile(workspace, id))
    await log.init()
    try {
      const system = deriveSurfaceMessages(await log.read())
        .filter(message => message.role === 'system')
        .map(message => message.content)
      expect(system.some(content => content.includes('workspace-write'))).toBe(true)
      expect(system.some(content => content.includes('read-only'))).toBe(true)
    } finally {
      await log.close()
    }
  })

  it('creates coding sessions with agent type and mode and patches mode', async () => {
    const dir = await tempDir('tnega-web-meta-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: 'coding session',
          agentType: 'coding',
          mode: 'plan',
        }),
      },
    ).then(r => r.json()) as { session: { id: string; agentType: string; mode: string } }
    expect(created.session).toMatchObject({
      agentType: 'coding',
      mode: 'plan',
    })
    const id = created.session.id

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      summary: { agentType?: string; mode?: string }
    }
    expect(detail.summary).toMatchObject({ agentType: 'coding', mode: 'plan' })

    const patched = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ mode: 'auto' }),
      },
    ).then(r => r.json()) as { summary: { mode: string; agentType: string } }
    expect(patched.summary).toMatchObject({ mode: 'auto', agentType: 'coding' })

    const fork = await apiFetch(
      server.url,
      `/api/sessions/${id}/fork?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as {
      session: { mode?: string; agentType?: string }
    }
    expect(fork.session).toMatchObject({ mode: 'auto', agentType: 'coding' })
  })

  it('forks a session with all history up to the selected user message', async () => {
    const dir = await tempDir('tnega-web-fork-at-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('mock reply')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    async function run(prompt: string): Promise<void> {
      const response = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(response.status).toBe(200)
      await response.text()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    await run('first turn')
    await run('second turn')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        id: string
        type: string
        payload: { role?: string; content?: string }
      }>
    }
    const messages = detail.events.filter(isMessageEvent)
    expect(messages.map(message => message.payload.content)).toEqual([
      'first turn',
      'mock reply',
      'second turn',
      'mock reply',
    ])
    const secondUser = messages.find(message => message.payload.content === 'second turn')!

    const fork = await apiFetch(
      server.url,
      `/api/sessions/${id}/fork?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ messageId: secondUser.id }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    expect(fork.session).toMatchObject({
      parentSessionId: id,
      forkedAtMessageId: secondUser.id,
    })

    const forkDetail = await apiFetch(
      server.url,
      `/api/sessions/${fork.session.id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        type: string
        payload: { role?: string; content?: string }
      }>
    }
    const forkMessages = forkDetail.events.filter(isMessageEvent)
    expect(forkMessages.map(message => message.payload.content)).toEqual([
      'first turn',
      'mock reply',
      'second turn',
    ])
  })

  it('continues a fork from the selected message without the parent tail', async () => {
    const dir = await tempDir('tnega-web-fork-continue-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('mock reply')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    async function run(sessionId: string, prompt: string): Promise<void> {
      const response = await apiFetch(
        server.url,
        `/api/sessions/${sessionId}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(response.status).toBe(200)
      await response.text()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    await run(id, 'first turn')
    await run(id, 'second turn')
    await run(id, 'third turn')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        id: string
        type: string
        payload: { role?: string; content?: string }
      }>
    }
    const messages = detail.events.filter(isMessageEvent)
    const secondUser = messages.find(message => message.payload.content === 'second turn')!

    const fork = await apiFetch(
      server.url,
      `/api/sessions/${id}/fork?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ messageId: secondUser.id }),
      },
    ).then(r => r.json()) as { session: { id: string } }

    await run(fork.session.id, 'forked turn')

    const forkDetail = await apiFetch(
      server.url,
      `/api/sessions/${fork.session.id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{ type: string; payload: { role?: string; content?: string } }>
    }
    const forkMessages = forkDetail.events
      .filter(isMessageEvent)
      .map(message => message.payload.content)
    expect(forkMessages).toEqual([
      'first turn',
      'mock reply',
      'second turn',
      'forked turn',
      'mock reply',
    ])

    const parentDetail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{ type: string; payload: { role?: string; content?: string } }>
    }
    const parentMessages = parentDetail.events
      .filter(isMessageEvent)
      .map(message => message.payload.content)
    expect(parentMessages).toEqual([
      'first turn',
      'mock reply',
      'second turn',
      'mock reply',
      'third turn',
      'mock reply',
    ])
  })

  it('truncates and resends from a user message', async () => {
    const dir = await tempDir('tnega-web-truncate-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('mock reply')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    async function run(prompt: string): Promise<void> {
      const response = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(response.status).toBe(200)
      await response.text()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    await run('first turn')
    await run('second turn')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        id: string
        type: string
        payload: { role?: string; content?: string }
      }>
    }
    const messages = detail.events.filter(isMessageEvent)
    const secondUser = messages.find(message => message.payload.content === 'second turn')!

    const truncated = await apiFetch(
      server.url,
      `/api/sessions/${id}/truncate?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ messageId: secondUser.id }),
      },
    )
    expect(truncated.status).toBe(200)

    const after = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        type: string
        payload: { role?: string; content?: string }
      }>
    }
    const afterMessages = after.events.filter(isMessageEvent)
    expect(afterMessages.map(message => message.payload.content)).toEqual([
      'first turn',
      'mock reply',
    ])

    await run('edited second turn')
    const edited = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        type: string
        payload: { role?: string; content?: string }
      }>
    }
    const editedMessages = edited.events.filter(isMessageEvent)
    expect(editedMessages.map(message => message.payload.content)).toEqual([
      'first turn',
      'mock reply',
      'edited second turn',
      'mock reply',
    ])
  })

  it('compacts a session into a summarized checkpoint', async () => {
    const dir = await tempDir('tnega-web-compact-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('x')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const response = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'a very long conversation with lots of words',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(response.status).toBe(200)
    await response.text()
    await new Promise(resolve => setTimeout(resolve, 20))

    const before = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as { context: { tokens: number; ratio: number } }
    expect(before.context.tokens).toBeGreaterThan(0)

    const compact = await apiFetch(
      server.url,
      `/api/sessions/${id}/compact?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    )
    expect(compact.status).toBe(200)
    // The fake model answers prose, not memory operations: memory stays as it was.
    await expect(readFile(join(workspace, '.tnega', 'MEMORY.md'), 'utf8')).rejects.toThrow(/ENOENT/)

    const after = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      context: { tokens: number; ratio: number }
      events: Array<{
        type: string
        payload?: {
          summary?: string
          messages?: Array<{
            role?: string
            content?: string
          }>
          content?: string
        }
      }>
    }
    expect(after.context.tokens).toBeLessThan(before.context.tokens)
    const checkpointIndex = after.events.findIndex(event => event.type === 'checkpoint')
    expect(checkpointIndex).toBeGreaterThanOrEqual(0)
    const checkpoint = after.events[checkpointIndex]
    expect(typeof checkpoint?.payload?.summary).toBe('string')
    expect(checkpoint?.payload?.messages?.length).toBeGreaterThan(0)
    // Compaction summarizes the model's view but never the human transcript:
    // the original prompt stays visible above the checkpoint marker, while the
    // surface (context.tokens) no longer counts it.
    const visibleMessages = after.events.filter(isMessageEvent)
    expect(
      visibleMessages.some(
        event => event.payload?.content === 'a very long conversation with lots of words',
      ),
    ).toBe(true)
    expect(
      after.events.filter(event => event.type === 'checkpoint').length,
    ).toBeGreaterThan(0)
  })

  it('keeps recent raw events and a surface checkpoint after compacting a long session', async () => {
    const dir = await tempDir('tnega-web-compact-tail-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('tail reply')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    for (const prompt of ['a'.repeat(80_000), 'b'.repeat(80_000)]) {
      const run = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(run.status).toBe(200)
      await run.text()
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const second = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'recent request',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(second.status).toBe(200)
    await second.text()
    await new Promise(resolve => setTimeout(resolve, 20))

    const before = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as { context: { tokens: number } }

    const compact = await apiFetch(
      server.url,
      `/api/sessions/${id}/compact?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    )
    expect(compact.status).toBe(200)

    const after = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      context: { tokens: number }
      events: Array<{
        type: string
        payload?: {
          content?: string
          messages?: Array<{ role?: string; content?: string }>
        }
      }>
    }
    expect(after.context.tokens).toBeLessThan(before.context.tokens)
    const checkpointIndex = after.events.findIndex(event => event.type === 'checkpoint')
    expect(checkpointIndex).toBeGreaterThanOrEqual(0)
    const checkpoint = after.events[checkpointIndex]
    expect(checkpoint?.payload?.messages?.length).toBeGreaterThan(0)
    // v6: the checkpoint prefix is the compressed summary; the recent tail is
    // preserved as raw message events AFTER the checkpoint, so the recent
    // request is visible on the surface again (not baked into the snapshot).
    const tailMessages = after.events.slice(checkpointIndex + 1).filter(isMessageEvent)
    expect(tailMessages.some(event => event.payload?.content === 'recent request')).toBe(true)
    expect(
      checkpoint?.payload?.messages?.some(message => message.content === 'recent request')
        ?? false,
    ).toBe(false)
  })

  it('reports provider usage and cache hit rate for a session', async () => {
    const dir = await tempDir('tnega-web-usage-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('hello from mock', 0, {
      prompt_tokens: 1_200,
      completion_tokens: 40,
      prompt_cache_hit_tokens: 900,
    })
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const run = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: JSON.stringify({ prompt: 'hi' }) },
    )
    expect(run.status).toBe(200)
    await run.text()

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      metrics: {
        responses: number
        promptTokens: number
        completionTokens: number
        cachedTokens: number
        cacheHitRate?: number
        tokensPerSecond?: number
      }
    }

    expect(detail.metrics).toMatchObject({
      responses: 1,
      promptTokens: 1_200,
      completionTokens: 40,
      cachedTokens: 900,
      cacheHitRate: 0.75,
    })
    expect(typeof detail.metrics.tokensPerSecond).toBe('number')
  })

  it('streams a run through SSE and persists the final message', async () => {
    const dir = await tempDir('tnega-web-run-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('hello from mock')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const response = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ prompt: 'say hello', allowNetwork: false, allowShell: false }),
      },
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('event: message_start')
    expect(text).toContain('hello from mock')
    expect(text).toContain('event: message_stop')
    expect(text).toContain('event: run/end')
    expect(text).toContain('event: done')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      summary: { title: string }
      events: Array<{ type: string; payload: { role?: string; content?: string } }>
    }
    expect(detail.summary.title).toBe('Mock session title')
    const messages = detail.events.filter(isMessageEvent)
    expect(messages).toHaveLength(2)
    expect(messages[0]!.type).toBe('user/message')
    expect(messages[1]!.type).toBe('assistant/message')
    expect(messages[1]!.payload.content).toBe('hello from mock')
  })

  it.skipIf(process.platform !== 'win32')(
    'rejects a concurrent run for the same session when workspace case differs',
    async () => {
      const dir = await tempDir('tnega-web-run-key-')
      const workspace = await mkdir(dir, 'workspace')
      const configFile = join(dir, 'config.json')
      const mock = await startMockLlm('never shown', 500)
      await writeFile(configFile, JSON.stringify({
        apiKey: 'test-key',
        baseUrl: mock.url,
        model: 'mock-model',
        temperature: 0,
      }), 'utf8')
      const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
      servers.push(server)

      const created = await apiFetch(
        server.url,
        `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
        { method: 'POST', body: '{}' },
      ).then(r => r.json()) as { session: { id: string } }
      const id = created.session.id

      const firstController = new AbortController()
      const first = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt: 'block',
            allowNetwork: false,
            allowShell: false,
          }),
          signal: firstController.signal,
        },
      )
      expect(first.status).toBe(200)

      const firstChar = workspace.slice(0, 1)
      const mixedWorkspace = `${firstChar === firstChar.toUpperCase()
        ? firstChar.toLowerCase()
        : firstChar.toUpperCase()}${workspace.slice(1)}`
      const second = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(mixedWorkspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt: 'blocked',
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(second.status).toBe(409)

      await first.text()
    },
  )

  it('keeps an active run alive after the SSE client disconnects', async () => {
    const dir = await tempDir('tnega-web-run-survives-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('late reply', 500)
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const controller = new AbortController()
    const first = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'keep running',
          allowNetwork: false,
          allowShell: false,
        }),
        signal: controller.signal,
      },
    )
    expect(first.status).toBe(200)
    controller.abort()

    const blocked = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'blocked',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(blocked.status).toBe(409)

    const detail = await waitForSession(
      server.url,
      workspace,
      id,
      session => !session.running,
    )
    const messages = detail.events
      .filter(isMessageEvent)
      .map(event => event.payload.content)
    expect(messages).toContain('late reply')
  })

  it('stops a running session only through the stop endpoint', async () => {
    const dir = await tempDir('tnega-web-run-stop-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('stopped reply', 500)
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const first = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'stop me',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(first.status).toBe(200)

    const running = await waitForSession(
      server.url,
      workspace,
      id,
      session => session.running && mock.requestCount() > 0,
    )
    expect(running.running).toBe(true)

    const stop = await apiFetch(
      server.url,
      `/api/sessions/${id}/stop?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    )
    expect(stop.status).toBe(200)

    const stopped = await waitForSession(
      server.url,
      workspace,
      id,
      session => !session.running,
    )
    expect(stopped.running).toBe(false)
    const stepEnd = stopped.events.find(event => event.type === 'step/end')
    const turnEnd = stopped.events.find(event => event.type === 'turn/end')
    expect(stepEnd?.payload).toMatchObject({
      finishReason: 'cancelled',
      cancelCause: { type: 'user' },
    })
    expect(turnEnd?.payload).toMatchObject({
      finishReason: 'cancelled',
      cancelCause: { type: 'user' },
    })

    const second = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'after stop',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(second.status).toBe(200)
    await second.text()
  })

  it('streams a generated plan and runs a coding session in plan mode', async () => {
    const dir = await tempDir('tnega-web-coding-plan-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const planJson = JSON.stringify({
      summary: 'Implement a greeting endpoint',
      items: [
        { title: 'Inspect the project' },
        { title: 'Add the endpoint' },
      ],
    })
    const mock = await startMockLlm(planJson)
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ agentType: 'coding', mode: 'plan' }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const response = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'build a greeting endpoint',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).toContain('event: plan/start')
    expect(text).toContain('event: plan/items')
    expect(text).toContain('event: plan/item')
    expect(text).toContain('event: plan/done')
    expect(text).toContain('Implement a greeting endpoint')
    expect(text).toContain('event: done')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        type: string
        payload: {
          items?: Array<{ id: string; title: string; status: string }>
          role?: string
          content?: string
        }
      }>
    }
    const plans = detail.events.filter(event => event.type === 'plan')
    expect(plans).toHaveLength(1)
    expect(plans[0]!.payload.items).toMatchObject([
      { id: 'plan-1', title: 'Inspect the project', status: 'pending' },
      { id: 'plan-2', title: 'Add the endpoint', status: 'pending' },
    ])
    const messages = detail.events.filter(isMessageEvent)
    const contents = messages.map(message => message.payload.content)
    expect(contents).toContain('build a greeting endpoint')
    expect(contents).toContain('Implement a greeting endpoint\n1. Inspect the project\n2. Add the endpoint')
    expect(detail.events.some(message => message.type === 'system/message')).toBe(false)
  })

  it('keeps a persisted plan when switching to auto mode without regenerating it', async () => {
    const dir = await tempDir('tnega-web-coding-execute-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const planJson = JSON.stringify({
      summary: 'Refactor the worker',
      items: [{ title: 'Extract helper' }, { title: 'Add tests' }],
    })
    const mock = await startMockLlm(planJson)
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ agentType: 'coding', mode: 'plan' }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    async function run(prompt: string): Promise<string> {
      const response = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(response.status).toBe(200)
      const text = await response.text()
      await new Promise(resolve => setTimeout(resolve, 20))
      return text
    }

    const first = await run('refactor the worker')
    expect(first).toContain('event: plan/start')
    expect(mock.requestCount()).toBe(1)

    const patched = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ mode: 'auto' }),
      },
    )
    expect(patched.status).toBe(200)

    const second = await run('continue with the plan')
    expect(second).toContain('event: message_start')
    expect(second).not.toContain('event: plan/start')
    expect(mock.requestCount()).toBe(2)

    // A resumed coding run must not double the coding system prompt: the first
    // run persisted it as a durable system/message, which already leads the
    // derived history, so the server prepends it again only on a fresh log.
    const resumedRun = mock.bodies().at(-1)
    const codingSystems = (resumedRun?.messages ?? []).filter(
      message => message.role === 'system'
        && (message.content ?? '').includes('You are Tnega'),
    )
    expect(codingSystems).toHaveLength(1)

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{
        type: string
        payload: { items?: Array<{ id: string; status: string }> }
      }>
    }
    const plans = detail.events.filter(event => event.type === 'plan')
    expect(plans).toHaveLength(1)
    expect(plans.at(-1)!.payload.items).toMatchObject([
      { id: 'plan-1', status: 'pending' },
      { id: 'plan-2', status: 'pending' },
    ])
  })

  it('runs a coding session in auto mode without generating a plan', async () => {
    const dir = await tempDir('tnega-web-coding-auto-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('auto mode reply')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ agentType: 'coding', mode: 'auto' }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const response = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt: 'just answer',
          allowNetwork: false,
          allowShell: false,
        }),
      },
    )
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain('event: plan/start')
    expect(text).toContain('auto mode reply')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{ type: string }>
    }
    expect(detail.events.filter(event => event.type === 'plan')).toHaveLength(0)
  })

  it('searches workspace files for @ mentions', async () => {
    const dir = await tempDir('tnega-web-file-search-')
    const workspace = await mkdir(dir, 'workspace')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile: join(dir, 'config.json') })
    servers.push(server)
    await writeFile(join(workspace, 'q2-report.docx'), 'x')
    await writeFile(join(workspace, 'notes.md'), 'x')
    const found = await apiFetch(server.url, `/api/files/search?workspace=${encodeURIComponent(workspace)}&q=report`).then(r => r.json()) as { files: string[] }
    expect(found.files).toEqual(['q2-report.docx'])
    expect((await apiFetch(server.url, '/api/files/search?q=x')).status).toBe(400)
  })

  it('serves workspace office files for preview and refuses anything else', async () => {
    const dir = await tempDir('tnega-web-files-')
    const workspace = await mkdir(dir, 'workspace')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile: join(dir, 'config.json') })
    servers.push(server)
    await writeFile(join(workspace, 'report.xlsx'), Buffer.from([0x50, 0x4b, 3, 4]))
    await writeFile(join(workspace, 'secret.env'), 'TOKEN=x')
    const query = (path: string): string => `/api/files?workspace=${encodeURIComponent(workspace)}&path=${encodeURIComponent(path)}`
    const file = (path: string): Promise<Response> => apiFetch(server.url, query(path))

    const ok = await file('report.xlsx')
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect([...new Uint8Array(await ok.arrayBuffer())]).toEqual([0x50, 0x4b, 3, 4])
    expect((await file('secret.env')).status).toBe(415)
    expect((await file('../outside.xlsx')).status).toBe(400)
    expect((await file('missing.xlsx')).status).toBe(404)
    // Without the client header a cross-site page cannot read workspace files.
    expect((await fetch(`${server.url}${query('report.xlsx')}`)).status).toBe(403)
  })

  it('runs a work session with the work persona and office tools', async () => {
    const dir = await tempDir('tnega-web-work-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('work reply')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: JSON.stringify({ agentType: 'work', mode: 'auto' }) },
    ).then(r => r.json()) as { session: { id: string, agentType?: string } }
    expect(created.session.agentType).toBe('work')
    const id = created.session.id

    const response = await apiFetch(
      server.url,
      `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: JSON.stringify({ prompt: 'summarize sales.csv into a workbook' }) },
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('work reply')

    const [request] = mock.bodies()
    const personas = request?.messages?.filter(message => message.role === 'system' && message.content?.includes('work assistant'))
    expect(personas).toHaveLength(1)
    expect(JSON.stringify(request)).toContain('office_create')

    const detail = await waitForSession(server.url, workspace, id, state => !state.running)
    expect(detail.events.filter(event => event.type === 'system/message')).toHaveLength(1)
  })

  it('lists and runs coding slash commands through frontend endpoints', async () => {
    const dir = await tempDir('tnega-web-coding-slash-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ agentType: 'coding', mode: 'plan' }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const commands = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/commands?workspace=${encodeURIComponent(workspace)}`,
    )
    expect(commands.status).toBe(200)
    const commandsBody = await commands.json() as {
      agentType: string
      mode: string
      commands: Array<{ name: string; description: string }>
    }
    expect(commandsBody).toMatchObject({
      agentType: 'coding',
      mode: 'plan',
    })
    expect(commandsBody.commands.map(command => command.name)).toEqual([
      '/plan',
      '/goal',
      '/mode',
      '/skills',
      '/mcp',
    ])

    const slash = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/mode', args: [] }),
      },
    )
    expect(slash.status).toBe(200)
    const slashBody = await slash.json() as {
      result: { kind: string; value: { current: string } }
    }
    expect(slashBody.result).toMatchObject({
      kind: 'json',
      value: { current: 'plan' },
    })
    const history = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{ type: string; payload: { kind?: string; command?: string; args?: string[] } }>
    }
    const slashMeta = history.events.filter(
      event => event.type === 'meta' && event.payload.kind === 'slash',
    )
    expect(slashMeta).toHaveLength(1)
    expect(slashMeta[0]?.payload).toMatchObject({
      command: '/mode',
      args: [],
    })

    const switched = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/mode', args: ['goal'] }),
      },
    )
    expect(switched.status).toBe(200)
    const switchedBody = await switched.json() as {
      mode: string
      result: { kind: string; value: { current: string; switched: boolean } }
    }
    expect(switchedBody.mode).toBe('goal')
    expect(switchedBody.result).toMatchObject({
      kind: 'json',
      value: { current: 'goal', switched: true },
    })

    const summary = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as { summary: { mode: string } }
    expect(summary.summary.mode).toBe('goal')

    const general = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const rejected = await apiFetch(
      server.url,
      `/api/sessions/${general.session.id}/coding/slash?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/mode', args: [] }),
      },
    )
    expect(rejected.status).toBe(400)
  })

  it('serves workspace skills and mcp survey through slash commands', async () => {
    const dir = await tempDir('tnega-web-coding-skills-mcp-')
    const workspace = await mkdir(dir, 'workspace')
    const { mkdir: fsMkdir, writeFile: fsWriteFile } = await import('node:fs/promises')
    await fsMkdir(join(workspace, '.tnega', 'skills', 'fixture'), { recursive: true })
    await fsWriteFile(
      join(workspace, '.tnega', 'skills', 'fixture', 'SKILL.md'),
      '# Fixture Skill\nDo the fixture thing.\n',
      'utf8',
    )
    const configFile = join(dir, 'config.json')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ agentType: 'coding', mode: 'auto' }),
      },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const skills = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/skills', args: [] }),
      },
    )
    expect(skills.status).toBe(200)
    const skillsBody = await skills.json() as {
      result: { kind: string; value: { skills: Array<{ name: string; description: string }> } }
    }
    expect(skillsBody.result).toMatchObject({
      kind: 'json',
      value: {
        skills: expect.arrayContaining([
          {
            name: 'fixture',
            description: 'Fixture Skill',
          },
        ]),
      },
    })

    const skillRead = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/skills', args: ['fixture'] }),
      },
    )
    const skillReadBody = await skillRead.json() as { result: { kind: string; text: string } }
    expect(skillReadBody.result).toEqual({
      kind: 'text',
      text: '# fixture\n\n# Fixture Skill\nDo the fixture thing.\n',
    })

    const historyBefore = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{ type: string; payload: { kind?: string } }>
    }
    const slashMetaBefore = historyBefore.events.filter(
      event => event.type === 'meta' && event.payload.kind === 'slash',
    ).length

    const skillCandidates = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash-candidates?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/skills' }),
      },
    )
    expect(skillCandidates.status).toBe(200)
    const skillCandidatesBody = await skillCandidates.json() as {
      candidates: Array<{ command: string; args: string[]; label: string; detail?: string }>
    }
    expect(skillCandidatesBody.candidates).toEqual(expect.arrayContaining([
      {
        command: '/skills',
        args: ['fixture'],
        label: 'fixture',
        detail: 'Fixture Skill',
      },
    ]))

    const mcpCandidates = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash-candidates?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/mcp' }),
      },
    )
    expect(mcpCandidates.status).toBe(200)
    const mcpCandidatesBody = await mcpCandidates.json() as {
      candidates: Array<{ command: string; args: string[]; label: string }>
    }
    expect(mcpCandidatesBody.candidates).toEqual([])

    const historyAfter = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      events: Array<{ type: string; payload: { kind?: string } }>
    }
    const slashMetaAfter = historyAfter.events.filter(
      event => event.type === 'meta' && event.payload.kind === 'slash',
    ).length
    expect(slashMetaAfter).toBe(slashMetaBefore)

    const mcp = await apiFetch(
      server.url,
      `/api/sessions/${id}/coding/slash?workspace=${encodeURIComponent(workspace)}`,
      {
        method: 'POST',
        body: JSON.stringify({ name: '/mcp', args: [] }),
      },
    )
    expect(mcp.status).toBe(200)
    const mcpBody = await mcp.json() as {
      result: { kind: string; value: { servers: unknown[]; tools: string[] } }
    }
    expect(mcpBody.result).toEqual({
      kind: 'json',
      value: {
        servers: [],
        tools: [],
      },
    })
  })
})

describe('web server with resident agents', () => {
  it.each([true, false])('steers the existing run without cancelling or duplicating messages (resident=%s)', async resident => {
    const dir = await tempDir('tnega-web-steer-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('continued', 150)
    await writeFile(configFile, JSON.stringify({ apiKey: 'test-key', baseUrl: mock.url, model: 'mock-model' }))
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile, resident })
    servers.push(server)
    const created = await apiFetch(server.url, `/api/sessions?workspace=${encodeURIComponent(workspace)}`, {
      method: 'POST', body: '{}',
    }).then(response => response.json()) as { session: { id: string } }
    const path = `/api/sessions/${created.session.id}`
    const scope = `?workspace=${encodeURIComponent(workspace)}`
    const idle = await apiFetch(server.url, `${path}/steer${scope}`, { method: 'POST', body: JSON.stringify({ prompt: 'idle' }) })
    expect(idle.status).toBe(409)
    const run = await apiFetch(server.url, `${path}/runs${scope}`, { method: 'POST', body: JSON.stringify({ prompt: 'start' }) })
    const malformed = await apiFetch(server.url, `${path}/steer${scope}`, { method: 'POST', body: JSON.stringify({ prompt: ' ' }) })
    expect(malformed.status).toBe(400)
    const wrongWorkspace = await apiFetch(server.url, `${path}/steer?workspace=${encodeURIComponent(dir)}`, {
      method: 'POST', body: JSON.stringify({ prompt: 'wrong workspace' }),
    })
    expect(wrongWorkspace.status).toBe(409)
    const attachments = [{ type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }]
    const steer = await apiFetch(server.url, `${path}/steer${scope}`, { method: 'POST', body: JSON.stringify({ prompt: 'change direction', attachments }) })
    expect(steer.status).toBe(200)
    const stream = await run.text()
    expect(stream).not.toContain('cancelled')
    const detail = await apiFetch(server.url, `${path}${scope}`).then(response => response.json()) as {
      events: Array<{ type: string; payload: { content?: string } }>
    }
    expect(detail.events.filter(event => event.type === 'user/message').map(event => event.payload.content)).toEqual(['start', 'change direction'])
    expect(JSON.stringify(mock.bodies())).toContain('change direction')
    // The steered turn's image is uploaded once, as bytes in a multipart body,
    // and every completion request after that carries only the file id.
    expect(mock.uploads()).toHaveLength(1)
    expect(mock.uploads()[0]).toContain('hello')
    expect(JSON.stringify(mock.bodies())).toContain('file-mock-1')
    expect(JSON.stringify(mock.bodies())).not.toContain('aGVsbG8=')
    const completed = await apiFetch(server.url, `${path}/steer${scope}`, { method: 'POST', body: JSON.stringify({ prompt: 'too late' }) })
    expect(completed.status).toBe(409)
  })

  it('keeps a resident durable-inbox agent across runs without duplicating turns', async () => {
    const dir = await tempDir('tnega-web-resident-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    const mock = await startMockLlm('resident ok')
    await writeFile(configFile, JSON.stringify({
      apiKey: 'test-key',
      baseUrl: mock.url,
      model: 'mock-model',
      temperature: 0,
    }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile, resident: true })
    servers.push(server)

    const created = await apiFetch(
      server.url,
      `/api/sessions?workspace=${encodeURIComponent(workspace)}`,
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    async function run(prompt: string): Promise<void> {
      const response = await apiFetch(
        server.url,
        `/api/sessions/${id}/runs?workspace=${encodeURIComponent(workspace)}`,
        {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            allowNetwork: false,
            allowShell: false,
          }),
        },
      )
      expect(response.status).toBe(200)
      await response.text()
    }

    await run('first turn')
    await run('second turn')

    const detail = await apiFetch(
      server.url,
      `/api/sessions/${id}?workspace=${encodeURIComponent(workspace)}`,
    ).then(r => r.json()) as {
      running: boolean
      events: Array<{ type: string; payload: { content?: string } }>
    }
    expect(detail.running).toBe(false)
    const users = detail.events
      .filter(event => event.type === 'user/message')
      .map(event => event.payload.content)
    // The resident agent persisted each turn exactly once: no duplicated or
    // re-spliced history across the two runs.
    expect(users).toEqual(['first turn', 'second turn'])
    expect(mock.bodies().length).toBe(2)
  })

  it('serves a long history a page at a time so the newest turn opens without the whole log', async () => {
    const dir = await tempDir('tnega-web-page-')
    const workspace = await mkdir(dir, 'workspace')
    const configFile = join(dir, 'config.json')
    await writeFile(configFile, JSON.stringify({ apiKey: 'test-key', model: 'mock-model' }), 'utf8')
    const server = await startWebServer({ port: 0, host: '127.0.0.1', configFile })
    servers.push(server)
    const created = await apiFetch(
      server.url,
      '/api/sessions?workspace=' + encodeURIComponent(workspace),
      { method: 'POST', body: '{}' },
    ).then(r => r.json()) as { session: { id: string } }
    const id = created.session.id

    const writer = new SessionLog(sessionFile(workspace, id))
    await writer.init()
    for (let turn = 1; turn <= 12; turn += 1) {
      await writer.append('turn/start', { turn })
      await writer.append('user/message', { content: 'question ' + turn })
      await writer.append('assistant/message', { content: 'answer ' + turn })
      await writer.append('turn/end', { turn, finishReason: 'stop' })
    }
    await writer.close()

    const base = '/api/sessions/' + id + '?workspace=' + encodeURIComponent(workspace)
    const read = (page: string) => apiFetch(server.url, base + page).then(r => r.json()) as Promise<{
      events: Array<{ type: string; seq: number; payload: { content?: string } }>
      page: { hasMore: boolean; beforeSeq?: number }
      surface?: unknown
    }>

    const newest = await read('&maxMessages=4')
    expect(newest.events.filter(isMessageEvent).map(event => event.payload.content))
      .toEqual(['question 11', 'answer 11', 'question 12', 'answer 12'])
    expect(newest.page.hasMore).toBe(true)
    // The model view is no longer duplicated on the wire: the browser renders
    // the transcript, and that copy was the largest thing nobody read.
    expect(newest.surface).toBeUndefined()

    const older = await read('&maxMessages=4&beforeSeq=' + String(newest.page.beforeSeq))
    expect(older.events.filter(isMessageEvent).map(event => event.payload.content))
      .toEqual(['question 9', 'answer 9', 'question 10', 'answer 10'])
    expect(older.page.hasMore).toBe(true)

    const oldest = await read('&maxMessages=400&beforeSeq=' + String(older.page.beforeSeq))
    expect(oldest.events.filter(isMessageEvent)).toHaveLength(16)
    expect(oldest.page.hasMore).toBe(false)

    // No page size means the whole transcript, as before paging existed.
    const whole = await read('')
    expect(whole.events.filter(isMessageEvent)).toHaveLength(24)
    expect(whole.page.hasMore).toBe(false)
  })
})

async function mkdir(parent: string, name: string): Promise<string> {
  const path = join(parent, name)
  await import('node:fs/promises').then(fs => fs.mkdir(path, { recursive: true }))
  return path
}
