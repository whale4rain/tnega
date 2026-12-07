import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startGatewayServer, startWebServer, type WebServer } from '@tnega/host'
import { clientTlsOptions, memoryNodeTls } from '@tnega/mtls'
import { request as httpsRequest } from 'node:https'
import { encodePrincipal, PRINCIPAL_HEADER } from '@tnega/accounts'
import { openAccounts, provisionGatewayRole } from '@tnega/runtime'
import { readFile, stat } from 'node:fs/promises'
import { connectWebSocket, startDaemon } from '@tnega/daemon'
import { CliError } from '../src/commands.js'
import { runServerCommand, type ServerIo } from '../src/server-command.js'

/**
 * Host layer (v2 gateway design §2.10, G3): a gateway and two real agent
 * nodes on one Postgres. A turn starts on A; A stops; the next turn, sent
 * through the same gateway, runs on B with A's history. Point
 * TNEGA_TEST_DATABASE_URL at a database whose login may create roles; the
 * test works in a schema of its own and drops it afterwards.
 */
const url = process.env.TNEGA_TEST_DATABASE_URL
const id = randomUUID().replaceAll('-', '').slice(0, 12)
const schema = `tnega_g3_${id}`
const role = `tnega_gw_${id}`
const scoped = url ? `${url}${url.includes('?') ? '&' : '?'}options=${encodeURIComponent(`-c search_path=${schema}`)}` : ''
const PASSWORD = 'a long owner password'

async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done))
  const address = probe.address()
  await new Promise<void>(done => probe.close(() => done()))
  return typeof address === 'object' && address ? address.port : 0
}

/** Whether `nodeId` (a lease holder) is the node serving at `server`'s address. */
async function nodeOf(nodeId: string, server: WebServer): Promise<boolean> {
  const client = new pg.Client({ connectionString: scoped })
  await client.connect()
  try {
    const { rows } = await client.query<{ internal_url: string }>('select internal_url from lease_node where id = $1', [nodeId])
    return rows[0]?.internal_url === server.url.replace(/\/$/u, '')
  } finally {
    await client.end()
  }
}

describe.skipIf(!url)('a gateway in front of two agent nodes', () => {
  let admin: pg.Client
  let dir: string
  let llm: Server
  const prompts: string[][] = []
  const servers: WebServer[] = []
  /** While set, the model answers only once it settles: a turn that is still running. */
  let gate: Promise<void> | undefined

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query(`create schema ${schema}`)
    dir = await mkdtemp(join(tmpdir(), 'tnega-gateway-e2e-'))
    llm = createServer((req, res) => {
      let body = ''
      req.on('data', chunk => { body += String(chunk) })
      req.on('end', async () => {
        const parsed: unknown = JSON.parse(body)
        const messages: unknown = typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'messages') : undefined
        const texts = Array.isArray(messages) ? messages.map(message => String(Reflect.get(message, 'content') ?? '')) : []
        if (!body.includes('Name this Session')) {
          prompts.push(texts)
          await gate
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'noted' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
      })
    })
    await new Promise<void>(done => llm.listen(0, '127.0.0.1', done))
  })
  afterAll(async () => {
    for (const server of servers.reverse()) await server.close().catch(() => undefined)
    await new Promise<void>(done => llm.close(() => done()))
    await admin.query(`drop schema if exists ${schema} cascade`)
    await admin.query(`drop owned by ${role}`).catch(() => undefined)
    await admin.query(`drop role if exists ${role}`)
    await admin.end()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  it('moves a session to the next node and keeps its history, all through one gateway', async () => {
    const llmAddress = llm.address()
    const configFile = join(dir, 'config.json')
    await writeFile(configFile, JSON.stringify({ apiKey: 'test', model: 'mock-model', protocol: 'openai', baseUrl: `http://127.0.0.1:${typeof llmAddress === 'object' && llmAddress ? llmAddress.port : 0}/v1` }))
    const tls = memoryNodeTls()
    const membersRoot = join(dir, 'members')
    const workspace = join(dir, 'work')
    const { accounts, close } = await openAccounts(scoped)
    await accounts.createAccount({ login: 'owner', role: 'owner', password: PASSWORD })
    await close()
    const gatewayLogin = await provisionGatewayRole({ url: scoped, role, password: 'gateway password' })

    const agent = async (): Promise<WebServer> => {
      const port = await freePort()
      const server = await startWebServer({
        port,
        configFile,
        browser: false,
        state: { sessions: { kind: 'postgres', url: scoped }, membersRoot },
        accounts: { url: scoped, membersRoot },
        agentNode: { tls: tls.agent, internalUrl: `https://127.0.0.1:${port}` },
      })
      servers.push(server)
      return server
    }
    const a = await agent()
    const gateway = await startGatewayServer({ url: gatewayLogin.url ?? '', tls: tls.gateway })
    servers.push(gateway)

    const signIn = await fetch(`${gateway.url}/api/auth/session`, {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'owner', password: PASSWORD, token: true }),
    })
    const { token } = await signIn.json() as { token: string }
    const call = (path: string, body?: unknown) => fetch(`${gateway.url}${path}?workspace=${encodeURIComponent(workspace)}`, {
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', authorization: `Bearer ${token}` },
    })
    const { session } = await (await call('/api/sessions', {})).json() as { session: { id: string } }
    expect(await (await call(`/api/sessions/${session.id}/runs`, { prompt: 'remember the word kestrel' })).text()).toContain('noted')

    const b = await agent()
    await a.close()
    servers.splice(servers.indexOf(a), 1)

    expect(await (await call(`/api/sessions/${session.id}/runs`, { prompt: 'which word was it?' })).text()).toContain('noted')
    // B answered with A's turn in the model's history: rebuilt from the Session log on Postgres.
    const last = prompts.at(-1) ?? []
    expect(last.some(text => text.includes('kestrel'))).toBe(true)
    expect(last.some(text => text.includes('which word was it?'))).toBe(true)
    const detail = await (await call(`/api/sessions/${session.id}`)).json() as { events: Array<{ type: string; payload: { content?: string } }> }
    expect(detail.events.filter(event => event.type === 'user/message').map(event => event.payload.content)).toEqual(['remember the word kestrel', 'which word was it?'])
    expect(b.url).toMatch(/^https:/u)
  }, 60_000)

  it('lets a quiet workspace go while its node keeps running, so another node can serve its session at once', async () => {
    const llmAddress = llm.address()
    const configFile = join(dir, 'config-move.json')
    await writeFile(configFile, JSON.stringify({ apiKey: 'test', model: 'mock-model', protocol: 'openai', baseUrl: `http://127.0.0.1:${typeof llmAddress === 'object' && llmAddress ? llmAddress.port : 0}/v1` }))
    const tls = memoryNodeTls()
    const membersRoot = join(dir, 'members')
    const workspace = join(dir, 'quiet')
    const agent = async (): Promise<WebServer> => {
      const port = await freePort()
      const server = await startWebServer({
        port, configFile, browser: false,
        state: { sessions: { kind: 'postgres', url: scoped }, membersRoot },
        accounts: { url: scoped, membersRoot },
        agentNode: { tls: tls.agent, internalUrl: `https://127.0.0.1:${port}`, owner: { idleMs: 200, renewMs: 100 } },
      })
      servers.push(server)
      return server
    }
    const a = await agent()
    const b = await agent()
    const { accounts, close } = await openAccounts(scoped)
    const owner = await accounts.findAccount('owner')
    await close()
    if (!owner) throw new Error('no owner')
    const principal = encodePrincipal({ account: owner, device: { id: '00000000-0000-0000-0000-0000000000e2', accountId: owner.id, kind: 'client', name: 'e2e', revoked: false } })
    // Straight to one node, as a gateway would send it.
    const direct = (node: WebServer, path: string, body?: unknown): Promise<{ status: number; text: string }> => new Promise((done, fail) => {
      const req = httpsRequest(new URL(`${path}?workspace=${encodeURIComponent(workspace)}`, node.url), {
        method: body === undefined ? 'GET' : 'POST', ...clientTlsOptions(tls.gateway, 'agent'),
        headers: { 'x-tnega-client': '1', 'content-type': 'application/json', [PRINCIPAL_HEADER]: principal },
      }, res => {
        let text = ''
        res.on('data', chunk => { text += String(chunk) })
        res.on('end', () => done({ status: res.statusCode ?? 0, text }))
      })
      req.once('error', fail)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
    const created = await direct(a, '/api/sessions', {})
    const { session } = JSON.parse(created.text) as { session: { id: string } }
    expect((await direct(a, `/api/sessions/${session.id}/runs`, { prompt: 'first on A' })).text).toContain('noted')
    // While A holds the workspace, B sends callers to A.
    expect((await direct(b, `/api/sessions/${session.id}/runs`, { prompt: 'too early' })).status).toBe(421)
    // A goes quiet and lets the workspace go, dropping its resident agent and the Session's writer lease.
    await expect.poll(async () => (await admin.query(`select count(*)::int as n from ${schema}.lease where until > now() and key like 'box:%quiet%'`)).rows[0]?.n, { timeout: 5_000 }).toBe(0)
    const moved = await direct(b, `/api/sessions/${session.id}/runs`, { prompt: 'then on B' })
    expect(moved.status).toBe(200)
    expect(moved.text).toContain('noted')
    expect(prompts.at(-1)?.some(text => text.includes('first on A'))).toBe(true)
  }, 60_000)

  it('splices a daemon through the gateway to a node, and to the next node when that one stops', async () => {
    // Nodes from the tests before trust another CA: only this test's two serve.
    for (const server of servers.splice(0).reverse()) await server.close().catch(() => undefined)
    const tls = memoryNodeTls()
    const membersRoot = join(dir, 'members')
    const agent = async (): Promise<WebServer> => {
      const port = await freePort()
      const server = await startWebServer({
        port, browser: false,
        state: { sessions: { kind: 'postgres', url: scoped }, membersRoot },
        accounts: { url: scoped, membersRoot },
        agentNode: { tls: tls.agent, internalUrl: `https://127.0.0.1:${port}` },
      })
      servers.push(server)
      return server
    }
    const a = await agent()
    const b = await agent()
    const gatewayLogin = await provisionGatewayRole({ url: scoped, role, password: 'gateway password' })
    const gateway = await startGatewayServer({ url: gatewayLogin.url ?? '', tls: tls.gateway })
    servers.push(gateway)
    const { accounts, close } = await openAccounts(scoped)
    const owner = await accounts.findAccount('owner')
    if (!owner) throw new Error('no owner')
    const issued = await accounts.createDevice(owner.id, { kind: 'daemon', name: 'laptop' }, owner.id)
    await close()
    const holder = async (): Promise<string | undefined> => {
      const { rows } = await admin.query<{ node_id: string }>(`select node_id from ${schema}.lease where key = $1 and until > now()`, [`device:${issued.principal.device.id}`])
      return rows[0]?.node_id
    }
    const states: string[] = []
    const daemon = startDaemon({
      connect: () => connectWebSocket(`${gateway.url.replace(/^http/u, 'ws')}/daemon`, { token: issued.token }),
      workspaces: [{ path: dir }],
      reconnect: { minDelayMs: 50, maxDelayMs: 200 },
      terminals: false,
      onState: state => { states.push(state) },
    })
    try {
      await expect.poll(() => daemon.state, { timeout: 10_000 }).toBe('ready')
      const first = await holder()
      expect(first).toBeDefined()
      // Stop whichever node took it: the daemon dials again and lands on the other one.
      const [stopping, staying] = await nodeOf(first ?? '', a) ? [a, b] : [b, a]
      await stopping.close()
      servers.splice(servers.indexOf(stopping), 1)
      await expect.poll(async () => daemon.state === 'ready' && (await holder()) !== undefined && (await holder()) !== first, { timeout: 20_000 }).toBe(true)
      expect(states).toContain('reconnecting')
      expect(staying.url).toMatch(/^https:/u)
    } finally {
      await daemon.close()
    }
  }, 60_000)

  it('drains a node with a turn running: the turn finishes there while new work goes to the other node', async () => {
    for (const server of servers.splice(0).reverse()) await server.close().catch(() => undefined)
    const llmAddress = llm.address()
    const configFile = join(dir, 'config-drain.json')
    await writeFile(configFile, JSON.stringify({ apiKey: 'test', model: 'mock-model', protocol: 'openai', baseUrl: `http://127.0.0.1:${typeof llmAddress === 'object' && llmAddress ? llmAddress.port : 0}/v1` }))
    const tls = memoryNodeTls()
    const membersRoot = join(dir, 'members')
    const agent = async (): Promise<WebServer> => {
      const port = await freePort()
      const server = await startWebServer({
        port, configFile, browser: false,
        state: { sessions: { kind: 'postgres', url: scoped }, membersRoot },
        accounts: { url: scoped, membersRoot },
        agentNode: { tls: tls.agent, internalUrl: `https://127.0.0.1:${port}`, owner: { renewMs: 100 } },
      })
      servers.push(server)
      return server
    }
    const a = await agent()
    const b = await agent()
    const gatewayLogin = await provisionGatewayRole({ url: scoped, role, password: 'gateway password' })
    const gateway = await startGatewayServer({ url: gatewayLogin.url ?? '', tls: tls.gateway })
    servers.push(gateway)
    const signIn = await fetch(`${gateway.url}/api/auth/session`, {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'owner', password: PASSWORD, token: true }),
    })
    const { token } = await signIn.json() as { token: string }
    const call = (workspace: string, path: string, body?: unknown) => fetch(`${gateway.url}${path}?workspace=${encodeURIComponent(workspace)}`, {
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', authorization: `Bearer ${token}` },
    })
    const holder = async (folder: string): Promise<string | undefined> => {
      const { rows } = await admin.query<{ node_id: string }>(`select node_id from ${schema}.lease where until > now() and key like $1`, [`box:%${folder}%`])
      return rows[0]?.node_id
    }
    const busyFolder = join(dir, 'deploying')
    const { session } = await (await call(busyFolder, '/api/sessions', {})).json() as { session: { id: string } }
    let release = (): void => undefined
    gate = new Promise<void>(resolve => { release = resolve })
    const asked = prompts.length
    try {
      const turn = call(busyFolder, `/api/sessions/${session.id}/runs`, { prompt: 'a long job' }).then(response => response.text())
      await expect.poll(() => prompts.length > asked, { timeout: 10_000 }).toBe(true)
      const first = await holder('deploying')
      const [draining, other] = await nodeOf(first ?? '', a) ? [a, b] : [b, a]
      if (!draining.drain) throw new Error('an agent node drains')
      const drained = draining.drain({ deadlineMs: 20_000 })
      await expect.poll(async () => (await admin.query<{ draining: boolean }>(`select draining from ${schema}.lease_node where id = $1`, [first])).rows[0]?.draining, { timeout: 5_000 }).toBe(true)
      // New work lands on the other node while the turn runs on.
      const fresh = join(dir, 'fresh')
      expect((await call(fresh, '/api/sessions', {})).ok).toBe(true)
      expect(await holder('fresh')).not.toBe(first)
      expect(await holder('deploying')).toBe(first)
      release()
      expect(await turn).toContain('noted')
      expect(await drained).toBe(true)
      expect(await holder('deploying')).toBeUndefined()
      // The next turn runs on the other node, with the first one's history.
      expect(await (await call(busyFolder, `/api/sessions/${session.id}/runs`, { prompt: 'after the deploy' })).text()).toContain('noted')
      expect(await nodeOf(await holder('deploying') ?? '', other)).toBe(true)
      expect(prompts.at(-1)?.some(text => text.includes('a long job'))).toBe(true)
    } finally {
      release()
      gate = undefined
    }
  }, 60_000)

  it('prepares the gateway tier with tnega server init --gateway, and keeps its login on a second run', async () => {
    const serverDir = join(dir, 'server')
    const sink: ServerIo & { written: string } = {
      written: '',
      out(text: string) { sink.written += text },
      err(text: string) { sink.written += text },
      ask: () => Promise.reject(new CliError('no terminal')),
      stdin: () => Promise.resolve(''),
    }
    try {
      expect(await runServerCommand(['init', '--gateway', '--dir', serverDir, '--database-url', scoped], sink, {})).toBe(0)
      const first = /TNEGA_GATEWAY_DATABASE_URL=(.+)/u.exec(await readFile(join(serverDir, 'server.env'), 'utf8'))?.[1]
      expect(first).toMatch(/^postgresql:\/\/tnega_gateway:/u)
      for (const file of ['ca.pem', 'gateway.pem', 'gateway-key.pem', 'agent.pem', 'agent-key.pem']) await stat(join(serverDir, 'tls', file))
      expect(await runServerCommand(['init', '--gateway', '--dir', serverDir], sink, {})).toBe(0)
      expect(/TNEGA_GATEWAY_DATABASE_URL=(.+)/u.exec(await readFile(join(serverDir, 'server.env'), 'utf8'))?.[1]).toBe(first)
      // The saved login connects, and reads only what a gateway may.
      const gateway = new pg.Client({ connectionString: first })
      await gateway.connect()
      try {
        await gateway.query('select key from lease')
        await expect(gateway.query('select * from session_event')).rejects.toThrow(/permission denied/u)
      } finally {
        await gateway.end()
      }
    } finally {
      await admin.query('drop owned by tnega_gateway').catch(() => undefined)
      await admin.query('drop role if exists tnega_gateway').catch(() => undefined)
    }
  }, 60_000)
})
