import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import type { Account, AccountService } from '@tnega/accounts'
import { accountsPg } from '@tnega/accounts-pg'
import type { DaemonLink } from '@tnega/daemon-protocol'
import { daemons, type DaemonRegistry } from '@tnega/daemons'
import { createRootCertificate } from '@tnega/egress-proxy'
import { MachineError, MachineService, type BoxSpec, type MachineFence, type MachineRef, type MachineState } from '@tnega/machine'
import { leaseKeys } from '@tnega/leases'
import { MemoryLeaseBoard, leasesMemory } from '@tnega/leases-memory'
import { machinePool, MachinePoolError, type MachinePool, type MachinePoolConfig } from '../src/index.js'

/** Which link served each call, by the order links were made: a call never needs an answer here. */
const linkCalls: string[] = []
let links = 0
/** While set, calls wait for it before answering: a call in flight. */
let callGate: Promise<void> | undefined
/** Links made while set announce `doze` and record `$/doze` and the wake. */
let dozeLinks = false
/** Send a notification from a link's daemon. */
const notifyFrom = new Map<string, (method: string, params: unknown) => void>()

function fakeLink(deviceId: string): DaemonLink {
  const listeners = new Set<(reason?: string) => void>()
  const notified = new Map<string, Set<(params: unknown) => void>>()
  let closed = false
  const serial = ++links
  notifyFrom.set(deviceId, (method, params) => { for (const listener of notified.get(method) ?? []) listener(params) })
  const link: DaemonLink = {
    deviceId,
    protocolVersion: 2,
    capabilities: { fs: true, process: true, http: true, platform: 'linux', ...(dozeLinks ? { doze: true } : {}) },
    workspaces: [{ id: 'ws_box', path: '/workspace' }],
    get closed() { return closed },
    call: method => {
      linkCalls.push(`${serial} ${method}`)
      // The wire answer, parsed as a daemon's would be.
      if (method === 'process/start' && !closed) return Promise.resolve(JSON.parse('{"handle":"job-1"}'))
      const answer = closed ? new Error('link closed') : new Error('answered')
      return (callGate ?? Promise.resolve()).then(() => { throw answer })
    },
    onNotification: (method, listener) => {
      const set = notified.get(method) ?? new Set()
      set.add(listener)
      notified.set(method, set)
      return () => { set.delete(listener) }
    },
    onClose(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    close(reason) {
      if (closed) return
      closed = true
      for (const listener of listeners) listener(reason)
    },
  }
  if (dozeLinks) {
    link.doze = () => { linkCalls.push(`${serial} $/doze`) }
    link.wake = () => { linkCalls.push(`${serial} wake`) }
  }
  return link
}

interface Box { key: string; spec: BoxSpec; state: MachineState; token: string; link?: DaemonLink }

/**
 * Boxes whose daemon dials back the moment they run: a new box with the token
 * in its spec, a resumed one with the token it had (as a checkpoint would).
 */
class FakeMachines extends MachineService {
  readonly kind = 'fake'
  readonly calls: string[] = []
  connect = true

  /** `boxes`: shared by two nodes' Providers on one box host. */
  constructor(ctx: Context, private readonly accounts: AccountService, private readonly registry: DaemonRegistry, readonly boxes = new Map<string, Box>()) {
    super(ctx)
  }

  async start(key: string, spec: BoxSpec): Promise<MachineRef> {
    const ref = `box-${key.slice(0, 8)}`
    const box = this.boxes.get(ref)
    this.calls.push(`${box?.state === 'paused' ? 'resume' : box?.state === 'running' ? 'again' : 'start'} ${ref}`)
    const next: Box = box && box.state !== 'missing' ? { ...box, state: 'running' } : { key, spec, state: 'running', token: spec.daemon.token }
    this.boxes.set(ref, next)
    if (this.connect && !next.link?.closed && next.link) return { ref }
    if (this.connect) setTimeout(() => { void this.dial(ref) }, 5)
    return { ref }
  }

  private async dial(ref: string): Promise<void> {
    const box = this.boxes.get(ref)
    if (!box || box.state !== 'running') return
    const principal = await this.accounts.authenticate(box.token)
    if (!principal) return
    box.link = fakeLink(principal.device.id)
    this.registry.add({ deviceId: principal.device.id, accountId: principal.account.id, link: box.link })
  }

  async pause(ref: string): Promise<void> {
    this.calls.push(`pause ${ref}`)
    const box = this.boxes.get(ref)
    if (!box) return
    box.state = 'paused'
    box.link?.close('paused')
  }

  async stop(ref: string): Promise<void> {
    this.calls.push(`stop ${ref}`)
    const box = this.boxes.get(ref)
    box?.link?.close('stopped')
    this.boxes.delete(ref)
  }

  async status(ref: string): Promise<MachineState> {
    return this.boxes.get(ref)?.state ?? 'missing'
  }

  override async freeze(ref: string, fence?: MachineFence): Promise<void> {
    this.calls.push(`freeze ${ref}${fence ? ` @${fence.epoch}` : ''}`)
    const box = this.boxes.get(ref)
    if (box?.state === 'running') box.state = 'frozen'
  }

  override async thaw(ref: string, fence?: MachineFence): Promise<void> {
    this.calls.push(`thaw ${ref}${fence ? ` @${fence.epoch}` : ''}`)
    const box = this.boxes.get(ref)
    if (box?.state === 'frozen') box.state = 'running'
  }
}

let db: PGlite
let ctx: Context
let dir: string
let machines: FakeMachines
let accounts: AccountService
let mia: Account

async function openPool(config: Partial<MachinePoolConfig> = {}): Promise<MachinePool> {
  await ctx.plugin(machinePool, {
    sql: db,
    serverUrl: 'ws://10.0.0.5:7777/daemon',
    plainServer: true,
    template: 'tnega-box',
    connectTimeoutMs: 2_000,
    ...config,
  })
  return ctx.get('machinePool')
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tnega-pool-'))
  db = new PGlite()
  ctx = new Context()
  await ctx.plugin(accountsPg, { sql: db })
  await ctx.plugin(daemons)
  accounts = ctx.get('accounts')
  machines = new FakeMachines(ctx, accounts, ctx.get('daemons'))
  mia = await accounts.createAccount({ login: 'mia', role: 'member', password: 'correct horse battery' })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  await db.close()
  await rm(dir, { recursive: true, force: true })
})

describe('machine pool', () => {
  it('starts one box per account and workspace, with a fresh daemon token, and reuses it', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir, sessionId: 's1' })
    expect(lease.workspacePath).toBe('/workspace')
    const box = [...machines.boxes.values()][0]
    expect(box?.spec).toMatchObject({
      template: 'tnega-box',
      hostWorkspace: dir,
      workspacePath: '/workspace',
      isolation: 'gvisor',
      network: { mode: 'none' },
      env: { TNEGA_DAEMON_ALLOW_WS: '1' },
      daemon: { serverUrl: 'ws://10.0.0.5:7777/daemon' },
    })
    const devices = await accounts.listDevices(mia.id)
    expect(devices.filter(device => device.kind === 'daemon').map(device => device.id)).toEqual([lease.deviceId])
    const again = await pool.acquire({ accountId: mia.id, workspace: dir, sessionId: 's2' })
    expect(again.machineId).toBe(lease.machineId)
    expect(again.link).toBe(lease.link)
    expect(machines.calls).toEqual([`start box-${lease.machineId.slice(0, 8)}`])
    const { rows } = await db.query<{ session_id: string }>('select session_id from machine_session order by session_id')
    expect(rows.map(row => row.session_id)).toEqual(['s1', 's2'])
    lease.release()
    again.release()
  })

  it('tells the box to start the Go daemon only when asked', async () => {
    const pool = await openPool({ daemon: 'go' })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    expect([...machines.boxes.values()][0]?.spec.env).toMatchObject({ TNEGA_DAEMON_IMPL: 'go' })
    lease.release()
  })

  it('pauses a box once it has been idle, and resumes it with the token it already had', async () => {
    const pool = await openPool({ idlePauseMs: 20 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect((await pool.row(lease.machineId))?.state).toBe('paused')
    const back = await pool.acquire({ accountId: mia.id, workspace: dir })
    // The checkpoint's daemon came back with its old token; the new one was revoked.
    expect(back.deviceId).toBe(lease.deviceId)
    const daemonsLeft = (await accounts.listDevices(mia.id)).filter(device => device.kind === 'daemon')
    expect(daemonsLeft.map(device => device.id)).toEqual([lease.deviceId])
    back.release()
  })

  it('pauses the least recently used idle box to stay under the cap, and refuses when all are busy', async () => {
    const pool = await openPool({ maxRunning: 1 })
    const first = await pool.acquire({ accountId: mia.id, workspace: join(dir, 'a') })
    await expect(pool.acquire({ accountId: mia.id, workspace: join(dir, 'b') })).rejects.toBeInstanceOf(MachinePoolError)
    first.release()
    const second = await pool.acquire({ accountId: mia.id, workspace: join(dir, 'b') })
    expect((await pool.row(first.machineId))?.state).toBe('paused')
    expect((await pool.row(second.machineId))?.state).toBe('running')
    second.release()
  })

  it('stops a box whose daemon never connects, and revokes its token', async () => {
    const pool = await openPool({ connectTimeoutMs: 50 })
    machines.connect = false
    await expect(pool.acquire({ accountId: mia.id, workspace: dir })).rejects.toMatchObject({ code: 'DAEMON_TIMEOUT' })
    expect(machines.calls.at(-1)).toMatch(/^stop /)
    expect((await accounts.listDevices(mia.id)).filter(device => device.kind === 'daemon')).toEqual([])
    expect((await pool.list())[0]?.state).toBe('cold')
  })

  it('reclaims boxes nobody used for long: stopped, token revoked, row gone', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    expect(await pool.reclaim(Date.now() + 8 * 24 * 3_600_000)).toBe(0)
    lease.release()
    expect(await pool.reclaim(Date.now() + 8 * 24 * 3_600_000)).toBe(1)
    expect(await pool.list()).toEqual([])
    expect(await accounts.authenticate('x')).toBeUndefined()
    expect((await accounts.listDevices(mia.id)).filter(device => device.kind === 'daemon')).toEqual([])
    expect(lease.link.closed).toBe(true)
  })

  it('gives an egress box the proxy, its own token and the CA, and the proxy knows that token', async () => {
    const root = createRootCertificate()
    const pool = await openPool({ egress: { listen: { host: '127.0.0.1', port: 0 }, advertise: '10.0.0.5', root, allow: ['registry.npmjs.org'] } })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const spec = [...machines.boxes.values()][0]?.spec
    if (spec?.network.mode !== 'egress') throw new Error('expected an egress box')
    expect(spec.network.egress.proxyUrl).toMatch(/^http:\/\/10\.0\.0\.5:\d+$/)
    expect(spec.network.egress.proxyAddresses).toEqual(['10.0.0.5'])
    expect(spec.network.egress.caCertificate).toBe(root.certificatePem)
    expect(pool.egressPolicy(spec.network.egress.token)?.allow).toEqual(['registry.npmjs.org'])
    expect(pool.egressPolicy('someone else')).toBeUndefined()
    lease.release()
    await pool.stop(lease.machineId)
    expect(pool.egressPolicy(spec.network.egress.token)).toBeUndefined()
  })
})

describe('machine pool keys', () => {
  it('sends a remembered GITHUB_TOKEN to GitHub through the proxy, and reads keys again on resume', async () => {
    const root = createRootCertificate()
    const secrets: Record<string, string> = {}
    const pool = await openPool({
      egress: { listen: { host: '127.0.0.1', port: 0 }, advertise: '10.0.0.5', root, allow: ['registry.npmjs.org'] },
      rememberedSecrets: async () => ({ ...secrets }),
    })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const spec = [...machines.boxes.values()][0]?.spec
    if (spec?.network.mode !== 'egress') throw new Error('expected an egress box')
    expect(spec.env?.GIT_TERMINAL_PROMPT).toBe('0')
    expect(pool.egressPolicy(spec.network.egress.token)?.credentials).toEqual([])
    lease.release()
    await pool.pause(lease.machineId)

    secrets.GITHUB_TOKEN = 'ghp_example'
    const again = await pool.acquire({ accountId: mia.id, workspace: dir })
    const credentials = pool.egressPolicy(spec.network.egress.token)?.credentials ?? []
    expect(credentials.map(credential => credential.host)).toEqual(['github.com', 'api.github.com'])
    expect(credentials[0]?.headers.authorization).toBe(`Basic ${Buffer.from('x-access-token:ghp_example').toString('base64')}`)
    expect(credentials[1]?.headers.authorization).toBe('Bearer ghp_example')
    again.release()
  })

  it('gives a key saved while the box runs to its proxy at once, and names what the proxy adds', async () => {
    const root = createRootCertificate()
    const secrets: Record<string, string> = { OTHER: 'kept-out' }
    const pool = await openPool({
      egress: { listen: { host: '127.0.0.1', port: 0 }, advertise: '10.0.0.5', root, allow: ['registry.npmjs.org'] },
      rememberedSecrets: async () => ({ ...secrets }),
    })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const spec = [...machines.boxes.values()][0]?.spec
    if (spec?.network.mode !== 'egress') throw new Error('expected an egress box')
    expect(await pool.proxiedSecrets(dir)).toEqual([])

    secrets.GITHUB_TOKEN = 'ghp_example'
    await pool.refreshPolicies()
    expect((pool.egressPolicy(spec.network.egress.token)?.credentials ?? []).map(credential => credential.host)).toEqual(['github.com', 'api.github.com'])
    // Only names the proxy really adds: never a secret it does not use.
    expect(await pool.proxiedSecrets(dir)).toEqual(['GITHUB_TOKEN'])

    delete secrets.GITHUB_TOKEN
    await pool.refreshPolicies()
    expect(pool.egressPolicy(spec.network.egress.token)?.credentials).toEqual([])
    lease.release()
    await pool.stop(lease.machineId)
    // A stopped box gets no policy back.
    await pool.refreshPolicies()
    expect(pool.egressPolicy(spec.network.egress.token)).toBeUndefined()
  })

  it('never lets a slow refresh put back a key a later one removed', async () => {
    const root = createRootCertificate()
    const secrets: Record<string, string> = {}
    let hold: Promise<void> | undefined
    const pool = await openPool({
      egress: { listen: { host: '127.0.0.1', port: 0 }, advertise: '10.0.0.5', root, allow: ['registry.npmjs.org'] },
      rememberedSecrets: async () => {
        const seen = { ...secrets }
        if (hold) await hold
        return seen
      },
    })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const spec = [...machines.boxes.values()][0]?.spec
    if (spec?.network.mode !== 'egress') throw new Error('expected an egress box')

    // The first refresh reads the store while the key is saved, then stalls.
    secrets.GITHUB_TOKEN = 'ghp_example'
    let release: () => void = () => undefined
    hold = new Promise(resolve => { release = resolve })
    const slow = pool.refreshPolicies()
    await new Promise(resolve => setTimeout(resolve, 20))
    // The key is removed and a second refresh asked for while the first stalls.
    delete secrets.GITHUB_TOKEN
    hold = undefined
    const later = pool.refreshPolicies()
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    await Promise.all([slow, later])
    expect(pool.egressPolicy(spec.network.egress.token)?.credentials).toEqual([])
    lease.release()
  })

  it('names no proxied secrets when boxes have no egress proxy', async () => {
    const pool = await openPool({ rememberedSecrets: async () => ({ GITHUB_TOKEN: 'ghp_example' }) })
    expect(await pool.proxiedSecrets(dir)).toEqual([])
  })
})

describe('machine pool scopes', () => {
  it('gives each Project thread of a workspace its own box', async () => {
    const pool = await openPool()
    const own = await pool.acquire({ accountId: mia.id, workspace: dir })
    const thread = await pool.acquire({ accountId: mia.id, workspace: dir, scope: 'thread:t1' })
    const other = await pool.acquire({ accountId: mia.id, workspace: dir, scope: 'thread:t2' })
    expect(new Set([own.machineId, thread.machineId, other.machineId]).size).toBe(3)
    expect((await pool.row(thread.machineId))?.scope).toBe('thread:t1')
    // Each box mounts the same folder.
    expect([...machines.boxes.values()].map(box => box.spec.hostWorkspace)).toEqual([dir, dir, dir])
    for (const lease of [own, thread, other]) lease.release()
    await pool.stopScope({ accountId: mia.id, workspace: dir, scope: 'thread:t1' })
    expect((await pool.list()).map(row => row.scope).sort()).toEqual(['', 'thread:t2'])
  })

  it('lets a thread\'s box pause while its agent waits, and resumes it on the next call', async () => {
    const pool = await openPool({ idlePauseMs: 10 })
    const link = await pool.leasedLink({ accountId: mia.id, workspace: dir, scope: 'thread:t1', idleMs: 10 })
    const machineId = (await pool.list())[0]?.id ?? ''
    expect(link.capabilities.platform).toBe('linux')
    let heard = 0
    link.onClose(() => { heard += 1 })
    await expect(link.call('fs/stat', { workspaceId: 'ws_box', path: '/workspace' })).rejects.toThrow('answered')
    // No calls: the lease goes, then the pool pauses the box (and its daemon link closes).
    await expect.poll(async () => (await pool.row(machineId))?.state, { timeout: 2_000 }).toBe('paused')
    expect(link.leased).toBe(false)
    expect(heard).toBe(1)
    const before = linkCalls.length
    await expect(link.call('fs/stat', { workspaceId: 'ws_box', path: '/workspace' })).rejects.toThrow('answered')
    expect((await pool.row(machineId))?.state).toBe('running')
    // The second call ran on the resumed box's new connection, not the closed one.
    const [first, second] = [linkCalls[before - 1]?.split(' ')[0], linkCalls[before]?.split(' ')[0]]
    expect(second).not.toBe(first)
    link.close()
    expect(link.closed).toBe(true)
    await expect(link.call('fs/stat', { workspaceId: 'ws_box', path: '/workspace' })).rejects.toThrow(/closed/)
  })
})

describe('machine pool after a restart', () => {
  it('pauses a box that was running when the server stopped, on the same idle clock', async () => {
    const pool = await openPool({ idlePauseMs: 60_000 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    // The server stops (timers gone) and comes back after the box has been idle long enough.
    await pool.dispose()
    await db.query(`update machine set last_used = now() - interval '2 minutes', idle_since = now() - interval '2 minutes'`)
    // What a new pool does at mount.
    await pool.restore()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect((await pool.row(lease.machineId))?.state).toBe('paused')
  })
})

describe('machine pool peek', () => {
  it('finds a running box without waking a sleeping one or resetting its idle clock', async () => {
    const pool = await openPool()
    expect(pool.mountsHostWorkspace).toBe(true)
    expect(await pool.peek({ accountId: mia.id, workspace: dir })).toBeUndefined()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const seen = await pool.peek({ accountId: mia.id, workspace: dir })
    expect(seen?.machineId).toBe(lease.machineId)
    expect(seen?.link).toBe(lease.link)
    lease.release()
    await pool.pause(lease.machineId)
    expect(await pool.peek({ accountId: mia.id, workspace: dir })).toBeUndefined()
    expect((await pool.row(lease.machineId))?.state).toBe('paused')
    // Another scope's box is another box.
    expect(await pool.peek({ accountId: mia.id, workspace: dir, scope: 'thread:t1' })).toBeUndefined()
  })

  it('says when boxes keep their own volume instead of the host folder', async () => {
    expect((await openPool({ hostWorkspace: false })).mountsHostWorkspace).toBe(false)
  })
})

describe('machine pool meter', () => {
  it('counts tool, wait and idle time, the start and pause latencies, and writes them', async () => {
    let now = Date.now()
    const pool = await openPool({ now: () => now, metricsFlushMs: 3_600_000 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const id = lease.machineId
    expect(pool.meter.phase(id)).toBe('wait')
    now += 2_000
    let answer = (): void => undefined
    callGate = new Promise(resolve => { answer = resolve })
    const call = lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    // The call first takes an active slot (free here), then runs.
    await new Promise(resolve => setImmediate(resolve))
    expect(pool.meter.phase(id)).toBe('tool')
    callGate = undefined
    answer()
    now += 500
    await call
    expect(pool.meter.phase(id)).toBe('wait')
    now += 1_000
    lease.release()
    expect(pool.meter.phase(id)).toBe('idle')
    now += 4_000
    await pool.pause(id)
    expect(pool.meter.phase(id)).toBe('paused')
    now += 3_000

    const metrics = pool.metrics()
    const box = metrics.boxes.find(entry => entry.machineId === id)
    expect(box?.totals).toMatchObject({ tool: 500, wait: 3_000, idle: 4_000, paused: 3_000 })
    expect(metrics.dutyCycle).toBeCloseTo(500 / 7_500)
    expect(metrics.transitions.map(entry => entry.kind).sort()).toEqual(['pause', 'start'])

    await pool.flushMetrics()
    const phase = await db.query<{ tool_ms: string; wait_ms: string; idle_ms: string; paused_ms: string }>(
      `select sum(tool_ms)::text as tool_ms, sum(wait_ms)::text as wait_ms, sum(idle_ms)::text as idle_ms, sum(paused_ms)::text as paused_ms
       from box_phase where machine_id = $1::uuid`, [id])
    expect(phase.rows[0]).toEqual({ tool_ms: '500', wait_ms: '3000', idle_ms: '4000', paused_ms: '3000' })
    const transitions = await db.query<{ kind: string }>(`select kind from box_transition where machine_id = $1::uuid order by kind`, [id])
    expect(transitions.rows.map(row => row.kind)).toEqual(['pause', 'start'])

    // A second flush adds only what is new, even when two run at once.
    now += 1_000
    await Promise.all([pool.flushMetrics(), pool.flushMetrics()])
    const again = await db.query<{ paused_ms: string }>(`select sum(paused_ms)::text as paused_ms from box_phase where machine_id = $1::uuid`, [id])
    expect(again.rows[0]?.paused_ms).toBe('4000')
    expect((await db.query(`select 1 from box_transition`)).rows).toHaveLength(2)
  })

  it('keeps a lease link the same object across leases and in peek', async () => {
    const pool = await openPool()
    const first = await pool.acquire({ accountId: mia.id, workspace: dir })
    const second = await pool.acquire({ accountId: mia.id, workspace: dir })
    expect(second.link).toBe(first.link)
    expect((await pool.peek({ accountId: mia.id, workspace: dir }))?.link).toBe(first.link)
    first.release()
    second.release()
  })

  it('counts a resume, and forgets a stopped box once its numbers are written', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    await pool.pause(lease.machineId)
    ;(await pool.acquire({ accountId: mia.id, workspace: dir })).release()
    await pool.stop(lease.machineId)
    expect(pool.metrics().transitions.map(entry => entry.kind).sort()).toEqual(['pause', 'resume', 'start', 'stop'])
    await pool.flushMetrics()
    expect(pool.meter.phase(lease.machineId)).toBeUndefined()
  })
})

describe('machine pool shared by several nodes (v2 gateway §2.7)', () => {
  /** A second server process on the same database: its own context, daemons and Provider handle. */
  async function secondNode(config: Partial<MachinePoolConfig> = {}, setup?: (other: Context) => Promise<void>): Promise<{ pool: MachinePool; machines: FakeMachines; ctx: Context }> {
    const other = new Context()
    await other.plugin(accountsPg, { sql: db })
    await other.plugin(daemons)
    await setup?.(other)
    const otherMachines = new FakeMachines(other, other.get('accounts'), other.get('daemons'), machines.boxes)
    await other.plugin(machinePool, { sql: db, serverUrl: 'ws://10.0.0.5:7777/daemon', plainServer: true, template: 'tnega-box', connectTimeoutMs: 2_000, ...config })
    nodes.push(other)
    return { pool: other.get('machinePool'), machines: otherMachines, ctx: other }
  }
  const nodes: Context[] = []
  afterEach(async () => {
    for (const node of nodes.splice(0)) await node.fiber.dispose()
  })

  it('never pauses a box another node holds a lease on', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await db.query(`update machine set idle_since = now() - interval '1 hour', last_used = now() - interval '1 hour'`)
    const other = await secondNode({ idlePauseMs: 1 })
    await other.pool.pause(lease.machineId)
    expect(await other.pool.pauseIdle()).toBe(0)
    expect((await pool.row(lease.machineId))?.state).toBe('running')
    expect(other.machines.calls.filter(call => call.startsWith('pause'))).toEqual([])
    lease.release()
  })

  it('lets a dead node\'s lease run out, then pauses the box as idle', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    // The node holding the lease dies: its row stays, nobody renews it.
    await db.query(`update machine_lease set until = now() - interval '2 minutes'`)
    await db.query(`update machine set last_used = now() - interval '1 hour'`)
    const other = await secondNode({ idlePauseMs: 60_000 })
    expect(await other.pool.pauseIdle()).toBe(1)
    expect((await pool.row(lease.machineId))?.state).toBe('paused')
  })

  it('counts boxes started by any node against the host cap', async () => {
    const pool = await openPool({ maxRunning: 1, host: 'h1' })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const other = await secondNode({ maxRunning: 1, host: 'h1' })
    const otherDir = await mkdtemp(join(tmpdir(), 'tnega-pool-b-'))
    try {
      await expect(other.pool.acquire({ accountId: mia.id, workspace: otherDir })).rejects.toMatchObject({ code: 'POOL_FULL' })
      // On another host there is room.
      const elsewhere = await secondNode({ maxRunning: 1, host: 'h2' })
      const second = await elsewhere.pool.acquire({ accountId: mia.id, workspace: otherDir })
      expect(second.machineId).not.toBe(lease.machineId)
      second.release()
    } finally {
      lease.release()
      await rm(otherDir, { recursive: true, force: true })
    }
  })

  it('lets go of a box it failed to start, so another node can start it', async () => {
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool({ maxRunning: 1, host: 'h1' })
    const busy = await pool.acquire({ accountId: mia.id, workspace: dir })
    const otherDir = await mkdtemp(join(tmpdir(), 'tnega-pool-b-'))
    try {
      await expect(pool.acquire({ accountId: mia.id, workspace: otherDir })).rejects.toMatchObject({ code: 'POOL_FULL' })
      const other = await secondNode({ maxRunning: 1, host: 'h2' }, async node => { await node.plugin(leasesMemory, { board, nodeId: 'node-b' }) })
      const started = await other.pool.acquire({ accountId: mia.id, workspace: otherDir })
      expect(started.machineId).not.toBe(busy.machineId)
      started.release()
    } finally {
      busy.release()
      await rm(otherDir, { recursive: true, force: true })
    }
  })

  it('touches no lease row or idle clock of a box another node owns', async () => {
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    await pool.dispose()
    const before = await db.query<{ idle_since: string }>(`select idle_since::text as idle_since from machine`)
    const other = await secondNode({}, async node => { await node.plugin(leasesMemory, { board, nodeId: 'node-b' }) })
    await expect(other.pool.acquire({ accountId: mia.id, workspace: dir })).rejects.toMatchObject({ code: 'BOX_ELSEWHERE' })
    await expect(other.pool.stop(lease.machineId)).rejects.toMatchObject({ code: 'BOX_ELSEWHERE' })
    expect((await db.query(`select 1 from machine_lease where until > now()`)).rows).toHaveLength(0)
    expect((await db.query<{ idle_since: string }>(`select idle_since::text as idle_since from machine`)).rows).toEqual(before.rows)
    expect((await pool.row(lease.machineId))?.state).toBe('running')
  })

  it('makes room with an idle box it can pause when another node owns the oldest one', async () => {
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool({ maxRunning: 2, host: 'h1' })
    const other = await secondNode({ maxRunning: 2, host: 'h1' }, async node => { await node.plugin(leasesMemory, { board, nodeId: 'node-b' }) })
    const dirs = await Promise.all([0, 1, 2].map(index => mkdtemp(join(tmpdir(), `tnega-pool-v${index}-`))))
    try {
      // The oldest idle box belongs to node B; the newer one to node A.
      const theirs = await other.pool.acquire({ accountId: mia.id, workspace: dirs[0] ?? '' })
      theirs.release()
      const mine = await pool.acquire({ accountId: mia.id, workspace: dirs[1] ?? '' })
      mine.release()
      await Promise.all([pool.dispose(), other.pool.dispose()])
      await db.query(`update machine set last_used = now() - interval '1 hour' where id = $1::uuid`, [theirs.machineId])
      const third = await pool.acquire({ accountId: mia.id, workspace: dirs[2] ?? '' })
      expect((await pool.row(mine.machineId))?.state).toBe('paused')
      expect((await pool.row(theirs.machineId))?.state).toBe('running')
      third.release()
    } finally {
      await Promise.all(dirs.map(workspace => rm(workspace, { recursive: true, force: true })))
    }
  })

  it('leaves boxes idle from when the server stopped, not from when their runs began', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await db.query(`update machine set last_used = now() - interval '2 hours'`)
    await pool.dispose()
    const { rows } = await db.query<{ idle: boolean; last: boolean }>(
      `select idle_since > now() - interval '1 minute' as idle, last_used > now() - interval '1 minute' as last from machine`,
    )
    expect(rows[0]).toEqual({ idle: true, last: true })
    expect((await db.query(`select 1 from machine_lease`)).rows).toHaveLength(0)
    lease.release()
  })

  it('waits for a pause in progress before taking a lease, then resumes the box', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    // Let the release's write land first.
    await new Promise(resolve => setTimeout(resolve, 15))
    let finish = (): void => undefined
    const original = machines.pause.bind(machines)
    machines.pause = async ref => { await new Promise<void>(resolve => { finish = resolve }); await original(ref) }
    const pausing = pool.pause(lease.machineId)
    await new Promise(resolve => setTimeout(resolve, 30))
    const again = pool.acquire({ accountId: mia.id, workspace: dir })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect((await db.query(`select 1 from machine_lease where until > now()`)).rows).toHaveLength(0)
    finish()
    await pausing
    const resumed = await again
    expect(machines.calls.at(-1)).toMatch(/^resume /)
    resumed.release()
  })

  it('owns the box again after resuming it for a lease that waited on a pause', async () => {
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    await new Promise(resolve => setTimeout(resolve, 15))
    let finish = (): void => undefined
    const original = machines.pause.bind(machines)
    machines.pause = async ref => { await new Promise<void>(resolve => { finish = resolve }); await original(ref) }
    const pausing = pool.pause(lease.machineId)
    await new Promise(resolve => setTimeout(resolve, 30))
    const again = pool.acquire({ accountId: mia.id, workspace: dir })
    await new Promise(resolve => setTimeout(resolve, 30))
    finish()
    await pausing
    const resumed = await again
    const key = leaseKeys.box(mia.id, dir, '')
    expect((await ctx.get('leases').owner(key))?.nodeId).toBe('node-a')
    // And another node cannot take it while the box runs.
    const other = await secondNode({}, async node => { await node.plugin(leasesMemory, { board, nodeId: 'node-b' }) })
    await expect(other.pool.acquire({ accountId: mia.id, workspace: dir })).rejects.toMatchObject({ code: 'BOX_ELSEWHERE' })
    resumed.release()
  })

  it('leaves another node\'s dozing box alone when it restores, neither thawed nor marked cold', async () => {
    dozeLinks = true
    try {
      const board = new MemoryLeaseBoard()
      await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
      const pool = await openPool({ dozeAfterMs: 10 })
      const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
      await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
      await expect.poll(() => pool.dozing(lease.machineId), { timeout: 2_000 }).toBe(true)
      const ref = [...machines.boxes.keys()][0] ?? ''
      // Node B starts up (it restores at mount) and restores again.
      const other = await secondNode({}, async node => { await node.plugin(leasesMemory, { board, nodeId: 'node-b' }) })
      await other.pool.restore()
      expect((await pool.row(lease.machineId))?.state).toBe('running')
      expect(machines.boxes.get(ref)?.state).toBe('frozen')
      expect(other.machines.calls.some(call => call.startsWith('thaw'))).toBe(false)
      lease.release()
    } finally {
      dozeLinks = false
    }
  })

  it('does not mark a box cold when thawing it after a restart fails', async () => {
    dozeLinks = true
    try {
      const pool = await openPool({ dozeAfterMs: 10, idlePauseMs: 60_000 })
      const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
      await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
      await expect.poll(() => pool.dozing(lease.machineId), { timeout: 2_000 }).toBe(true)
      await pool.dispose()
      machines.thaw = async () => { throw new Error('runsc busy') }
      await pool.restore()
      expect((await pool.row(lease.machineId))?.state).toBe('running')
      lease.release()
    } finally {
      dozeLinks = false
    }
  })

  it('lets only the node that owns a box (ctx.leases) start or pause it', async () => {
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    lease.release()
    const other = await secondNode({}, async node => { await node.plugin(leasesMemory, { board, nodeId: 'node-b' }) })
    await expect(other.pool.acquire({ accountId: mia.id, workspace: dir })).rejects.toMatchObject({ code: 'BOX_ELSEWHERE' })
    await other.pool.pause(lease.machineId)
    expect((await pool.row(lease.machineId))?.state).toBe('running')
    // Once the owner pauses it, the box is anyone's.
    await pool.pause(lease.machineId)
    const taken = await other.pool.acquire({ accountId: mia.id, workspace: dir })
    expect(taken.machineId).toBe(lease.machineId)
    taken.release()
  })
})

describe('machine pool budgets (v2 box scheduling §3.2)', () => {
  async function workspaces(count: number): Promise<string[]> {
    return await Promise.all(Array.from({ length: count }, (_, index) => mkdtemp(join(tmpdir(), `tnega-pool-${index}-`))))
  }

  it('starts a fourth box while three wait on the model, when the host has the memory for it', async () => {
    const pool = await openPool({ memoryBudgetMb: 4 * 768 })
    const dirs = await workspaces(5)
    try {
      const leases = []
      for (const workspace of dirs.slice(0, 4)) leases.push(await pool.acquire({ accountId: mia.id, workspace }))
      expect(new Set(leases.map(lease => lease.machineId)).size).toBe(4)
      // Every box is busy and the memory is used up: the fifth is refused, naming the budget.
      await expect(pool.acquire({ accountId: mia.id, workspace: dirs[4] ?? '' })).rejects.toMatchObject({ code: 'POOL_FULL', message: expect.stringContaining('MiB') })
      // One lets go: it is paused to make room.
      leases[0]?.release()
      await new Promise(resolve => setTimeout(resolve, 20))
      const fifth = await pool.acquire({ accountId: mia.id, workspace: dirs[4] ?? '' })
      expect((await pool.row(leases[0]?.machineId ?? ''))?.state).toBe('paused')
      fifth.release()
      for (const lease of leases.slice(1)) lease.release()
    } finally {
      await Promise.all(dirs.map(workspace => rm(workspace, { recursive: true, force: true })))
    }
  })

  it('counts a bigger box against the memory budget by its own limit', async () => {
    const pool = await openPool({ memoryBudgetMb: 2_000, resources: { memoryMb: 1_500 } })
    const dirs = await workspaces(2)
    try {
      const first = await pool.acquire({ accountId: mia.id, workspace: dirs[0] ?? '' })
      await expect(pool.acquire({ accountId: mia.id, workspace: dirs[1] ?? '' })).rejects.toMatchObject({ code: 'POOL_FULL' })
      first.release()
    } finally {
      await Promise.all(dirs.map(workspace => rm(workspace, { recursive: true, force: true })))
    }
  })

  it('makes working calls share the host\'s active slots, and counts the wait', async () => {
    const pool = await openPool({ activeSlots: 1 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const give = (await pool.slots.take()).release
    const call = lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(pool.slots.waiting).toBe(1)
    expect(pool.meter.phase(lease.machineId)).toBe('wait')
    give()
    await call
    expect(pool.slots.inUse).toBe(0)
    expect(pool.metrics().slotWait).toMatchObject({ count: 1, waited: 1 })
    // Opening a stream takes no slot.
    const held = (await pool.slots.take()).release
    await lease.link.call('stream/close', { stream: 's' }).catch(() => undefined)
    held()
    expect(pool.metrics().slotWait.count).toBe(1)
    lease.release()
  })
})

describe('machine pool daemon routing (v2 gateway §2.6)', () => {
  it('names the box key a box daemon belongs to, and nothing for any other daemon', async () => {
    const pool = await openPool()
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir, scope: 'thread:t1' })
    expect(await pool.keyOfDaemon(lease.deviceId)).toBe(leaseKeys.box(mia.id, dir, 'thread:t1'))
    // Routing is settled once the daemon is in: the box's device, not a pending one.
    expect((await db.query<{ next_device_id: string | null }>('select next_device_id from machine')).rows[0]?.next_device_id).toBeNull()
    const laptop = await accounts.createDevice(mia.id, { kind: 'daemon', name: 'laptop' }, mia.id)
    expect(await pool.keyOfDaemon(laptop.principal.device.id)).toBeUndefined()
    expect(await pool.keyOfDaemon('not a uuid')).toBeUndefined()
    lease.release()
  })
})

describe('machine pool doze (v2 box scheduling §3.5)', () => {
  afterEach(() => { dozeLinks = false })
  const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

  it('freezes a leased box between calls, and thaws it before the next call', async () => {
    dozeLinks = true
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool({ dozeAfterMs: 20 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await settle(60)
    expect(pool.dozing(lease.machineId)).toBe(true)
    const ref = [...machines.boxes.keys()][0] ?? ''
    expect(machines.boxes.get(ref)?.state).toBe('frozen')
    // The daemon heard `$/doze` before the freeze; the epoch fences the call.
    expect(machines.calls.at(-1)).toMatch(new RegExp(`^freeze ${ref} @\\d+$`))
    const serial = linkCalls.at(-1)?.split(' ')[0]
    expect(linkCalls.at(-1)).toBe(`${serial} $/doze`)
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    expect(machines.calls.at(-1)).toMatch(/^thaw /)
    expect(linkCalls.slice(-2)).toEqual([`${serial} wake`, `${serial} fs/stat`])
    expect(pool.dozing(lease.machineId)).toBe(false)
    expect(pool.metrics().transitions.map(entry => entry.kind)).toEqual(expect.arrayContaining(['freeze', 'thaw']))
    lease.release()
  })

  it('keeps a box hot while a background process runs in it', async () => {
    dozeLinks = true
    const pool = await openPool({ dozeAfterMs: 20 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('process/start', { workspaceId: 'ws_box', cwd: '.', command: 'npm run dev' })
    await settle(60)
    expect(pool.dozing(lease.machineId)).toBe(false)
    notifyFrom.get(lease.deviceId)?.('process/exit', { handle: 'job-1', exitCode: 0 })
    await settle(60)
    expect(pool.dozing(lease.machineId)).toBe(true)
    lease.release()
  })

  it('never freezes a box whose daemon does not announce doze', async () => {
    const pool = await openPool({ dozeAfterMs: 10 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await settle(50)
    expect(pool.dozing(lease.machineId)).toBe(false)
    expect(machines.calls.some(call => call.startsWith('freeze'))).toBe(false)
    lease.release()
  })

  it('does not freeze while a call waits for an active slot', async () => {
    dozeLinks = true
    const pool = await openPool({ dozeAfterMs: 20, activeSlots: 1 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const held = await pool.slots.take()
    // One call waits for the slot; another (no slot) ends meanwhile and would start the doze clock.
    const waiting = lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await lease.link.call('stream/close', { stream: 's' }).catch(() => undefined)
    await settle(60)
    expect(pool.dozing(lease.machineId)).toBe(false)
    expect(machines.calls.some(call => call.startsWith('freeze'))).toBe(false)
    held.release()
    await waiting
    await settle(60)
    expect(pool.dozing(lease.machineId)).toBe(true)
    lease.release()
  })

  it('stops dozing a box whose lease went to another node, and lets its frozen link go', async () => {
    dozeLinks = true
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool({ dozeAfterMs: 20 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await settle(60)
    expect(pool.dozing(lease.machineId)).toBe(true)
    // Another node takes the box's key (this one was cut off long enough for it to expire).
    const [key, entry] = [...board.leases.entries()].find(([, value]) => value.nodeId === 'node-a') ?? []
    if (!key || !entry) throw new Error('expected a box lease')
    board.leases.set(key, { nodeId: 'node-b', epoch: entry.epoch + 1, until: Date.now() + 60_000 })
    await pool.renewLeases()
    expect(pool.dozing(lease.machineId)).toBe(false)
    expect(lease.link.closed).toBe(true)
    // Not thawed here: the new owner thaws it, fenced by its higher epoch.
    expect(machines.calls.some(call => call.startsWith('thaw'))).toBe(false)
    lease.release()
  })

  it('never freezes a box this node lost, even after a call ends', async () => {
    dozeLinks = true
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    const pool = await openPool({ dozeAfterMs: 20 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    const [key, entry] = [...board.leases.entries()].find(([, value]) => value.nodeId === 'node-a') ?? []
    if (!key || !entry) throw new Error('expected a box lease')
    board.leases.set(key, { nodeId: 'node-b', epoch: entry.epoch + 1, until: Date.now() + 60_000 })
    await pool.renewLeases()
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await settle(60)
    expect(machines.calls.some(call => call.startsWith('freeze'))).toBe(false)
    lease.release()
  })

  it('keeps a background process holding the box across a reconnect of its daemon', async () => {
    dozeLinks = true
    const pool = await openPool({ dozeAfterMs: 20 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('process/start', { workspaceId: 'ws_box', cwd: '.', command: 'npm run dev' })
    // The daemon's connection drops and it dials again; the process keeps running in the box.
    lease.link.close('network blip')
    ctx.get('daemons').add({ deviceId: lease.deviceId, accountId: mia.id, link: fakeLink(lease.deviceId) })
    lease.release()
    const again = await pool.acquire({ accountId: mia.id, workspace: dir })
    await again.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await settle(60)
    expect(pool.dozing(again.machineId)).toBe(false)
    notifyFrom.get(again.deviceId)?.('process/exit', { handle: 'job-1', exitCode: 0 })
    await settle(60)
    expect(pool.dozing(again.machineId)).toBe(true)
    again.release()
  })

  it('lets a box go when its Provider says another node fenced it', async () => {
    dozeLinks = true
    const board = new MemoryLeaseBoard()
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a' })
    machines.freeze = async () => { throw new MachineError('box was acted on with a higher epoch', 'STALE_EPOCH') }
    const pool = await openPool({ dozeAfterMs: 10 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await expect.poll(() => lease.link.closed, { timeout: 2_000 }).toBe(true)
    expect(pool.dozing(lease.machineId)).toBe(false)
    lease.release()
  })

  it('claims a box again before thawing it once its local deadline passed', async () => {
    dozeLinks = true
    const board = new MemoryLeaseBoard()
    const clock = { at: 0 }
    await ctx.plugin(leasesMemory, { board, nodeId: 'node-a', monotonic: () => clock.at })
    const pool = await openPool({ dozeAfterMs: 10 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await expect.poll(() => pool.dozing(lease.machineId), { timeout: 2_000 }).toBe(true)
    // This node was stalled past its deadline; the store still says the box is its own.
    clock.at += 60_000
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    expect(machines.calls.at(-1)).toMatch(/^thaw .* @\d+$/u)
    expect(lease.link.closed).toBe(false)
    lease.release()
  })

  it('checkpoints a dozing box when it pauses, and lets one frozen at a restart run again', async () => {
    dozeLinks = true
    const pool = await openPool({ dozeAfterMs: 10, idlePauseMs: 60_000 })
    const lease = await pool.acquire({ accountId: mia.id, workspace: dir })
    await lease.link.call('fs/stat', { workspaceId: 'ws_box', path: '.' }).catch(() => undefined)
    await settle(40)
    expect(pool.dozing(lease.machineId)).toBe(true)
    const ref = [...machines.boxes.keys()][0] ?? ''
    // The server stops while the box is frozen; the next one lets it run.
    await pool.dispose()
    await pool.restore()
    expect(machines.boxes.get(ref)?.state).toBe('running')
    lease.release()
    await settle(20)
    await pool.pause(lease.machineId)
    expect((await pool.row(lease.machineId))?.state).toBe('paused')
    expect(pool.dozing(lease.machineId)).toBe(false)
  })
})
