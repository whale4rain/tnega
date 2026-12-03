import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { addServer, LOCAL, readConnections, saveConnections, useConnection } from '../src/connections.js'
import { ConnectionController, connectingSplashUrl, type ConnectionWindow } from '../src/connection-controller.js'

const LOCAL_ORIGIN = 'http://127.0.0.1:4317'
const REMOTE_URL = 'https://team.example.com'

function makeWindow() {
  const loaded: string[] = []
  const stop = vi.fn()
  let destroyed = false
  const loadURL = vi.fn(async (url: string) => { loaded.push(url) })
  const window: ConnectionWindow = {
    loadURL,
    isDestroyed: () => destroyed,
    webContents: { stop },
  }
  return {
    window,
    loaded,
    loadURL,
    stop,
    destroy: () => { destroyed = true },
  }
}

function okFetch() {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ name: 'tnega', version: '0.6.0' }), { status: 200 }))
}

function stalledFetch() {
  return vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true })
  }))
}

describe('ConnectionController', () => {
  let dir: string
  let file: string
  let serverId: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tnega-conn-ctrl-'))
    file = join(dir, 'connections.json')
    const added = addServer(LOCAL, 'Team', REMOTE_URL)
    serverId = added.server.id
    saveConnections(file, useConnection(added.connections, serverId))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })

  test('falls back immediately to this computer at startup when the saved server refuses or answers 502', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response('Bad Gateway', { status: 502 }))
    const onRemoteChanged = vi.fn()
    const controller = new ConnectionController({ file, fetcher, onRemoteChanged, connectTimeoutMs: 4_000 })
    const { window, loaded } = makeWindow()

    controller.beginStartupProbe()
    await controller.openInitial(window, LOCAL_ORIGIN)

    expect(loaded).toEqual([LOCAL_ORIGIN])
    expect(controller.activeServer()).toBeUndefined()
    expect(controller.state().active).toBe('local')
    expect(controller.state().error).toMatch(/Could not open Team.*502/)
    expect(readConnections(file).active).toBe('local')
    expect(onRemoteChanged).toHaveBeenLastCalledWith(undefined)
  })

  test('shows the connecting splash while a startup probe is slow, then falls back after connectTimeoutMs', async () => {
    const fetcher = stalledFetch()
    const onRemoteChanged = vi.fn()
    const controller = new ConnectionController({
      file,
      fetcher,
      onRemoteChanged,
      connectTimeoutMs: 120,
      connectingSplashDelayMs: 25,
    })
    const { window, loaded } = makeWindow()

    controller.beginStartupProbe()
    await controller.openInitial(window, LOCAL_ORIGIN)

    expect(loaded).toEqual([connectingSplashUrl(LOCAL_ORIGIN, 'Team'), LOCAL_ORIGIN])
    expect(controller.state().active).toBe('local')
    expect(controller.state().error).toMatch(/timed out/i)
    expect(readConnections(file).active).toBe('local')
    expect(onRemoteChanged).toHaveBeenLastCalledWith(undefined)
  })

  test('lets the user cancel a slow startup probe via switchToLocal / use(local) without waiting for timeout', async () => {
    vi.useFakeTimers()
    const fetcher = stalledFetch()
    const controller = new ConnectionController({
      file,
      fetcher,
      connectTimeoutMs: 4_000,
      connectingSplashDelayMs: 200,
    })
    const { window, loaded, stop } = makeWindow()

    controller.beginStartupProbe()
    const startup = controller.openInitial(window, LOCAL_ORIGIN)

    await vi.advanceTimersByTimeAsync(200)
    expect(loaded).toEqual([connectingSplashUrl(LOCAL_ORIGIN, 'Team')])

    const result = await controller.use('local', window)
    expect('state' in result && result.state.active).toBe('local')
    await vi.advanceTimersByTimeAsync(10)
    await startup

    expect(stop).toHaveBeenCalled()
    expect(loaded.at(-1)).toBe(LOCAL_ORIGIN)
    expect(controller.state().active).toBe('local')
    expect(controller.state().error).toBeUndefined()
    expect(readConnections(file).active).toBe('local')
  })

  test('bounds window.loadURL(server.url) after a passing probe and falls back to local if page load hangs', async () => {
    vi.useFakeTimers()
    const controller = new ConnectionController({
      file,
      fetcher: okFetch(),
      connectTimeoutMs: 2_000,
      loadTimeoutMs: 1_500,
    })
    const { window, loadURL, stop } = makeWindow()
    loadURL.mockImplementationOnce(() => new Promise(() => {}))

    controller.beginStartupProbe()
    const startup = controller.openInitial(window, LOCAL_ORIGIN)

    await vi.advanceTimersByTimeAsync(1_600)
    await startup

    expect(stop).toHaveBeenCalled()
    expect(loadURL).toHaveBeenNthCalledWith(1, REMOTE_URL)
    expect(loadURL).toHaveBeenNthCalledWith(2, LOCAL_ORIGIN)
    expect(controller.state().active).toBe('local')
    expect(controller.state().error).toMatch(/Timed out loading/)
    expect(readConnections(file).active).toBe('local')
  })

  test('probes before switching via use(serverId), keeping local intact when the server is unreachable', async () => {
    // Start on local with Team saved.
    saveConnections(file, { active: 'local', servers: readConnections(file).servers })
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error('ECONNREFUSED') })
    const controller = new ConnectionController({ file, fetcher, connectTimeoutMs: 1_000 })
    const { window, loaded } = makeWindow()

    controller.beginStartupProbe()
    await controller.openInitial(window, LOCAL_ORIGIN)
    expect(loaded).toEqual([LOCAL_ORIGIN])

    const answer = await controller.use(serverId, window)
    expect('error' in answer && answer.error).toMatch(/ECONNREFUSED/)
    expect(controller.state().active).toBe('local')
    expect(readConnections(file).active).toBe('local')
    // Never navigated away from local.
    expect(loaded).toEqual([LOCAL_ORIGIN])
  })

  test('falls back to local when a remote page fails to reload or answers with HTTP >= 400', async () => {
    const controller = new ConnectionController({ file, fetcher: okFetch() })
    const { window, loaded } = makeWindow()

    controller.beginStartupProbe()
    await controller.openInitial(window, LOCAL_ORIGIN)
    expect(loaded).toEqual([REMOTE_URL])
    expect(controller.state().active).toBe(serverId)

    // Sub-frame and aborted loads are ignored.
    controller.handleDidFailLoad(-102, 'ERR_CONNECTION_REFUSED', REMOTE_URL, false)
    controller.handleDidFailLoad(-3, 'ERR_ABORTED', REMOTE_URL, true)
    expect(controller.state().active).toBe(serverId)

    // Main-frame load failure returns to local.
    controller.handleDidFailLoad(-102, 'ERR_CONNECTION_REFUSED', `${REMOTE_URL}/`, true)
    await new Promise(resolve => setImmediate(resolve))
    expect(controller.state().active).toBe('local')
    expect(controller.state().error).toMatch(/ERR_CONNECTION_REFUSED/)
    expect(loaded.at(-1)).toBe(LOCAL_ORIGIN)

    // Switch back to remote, then simulate a 502 Bad Gateway navigation.
    const switched = await controller.use(serverId, window)
    expect('state' in switched && switched.state.active).toBe(serverId)
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.handleDidNavigate(`${REMOTE_URL}/`, 502, 'Bad Gateway')
    await new Promise(resolve => setImmediate(resolve))
    expect(controller.state().active).toBe('local')
    expect(controller.state().error).toMatch(/502 Bad Gateway/)
    expect(readConnections(file).active).toBe('local')
    expect(loaded.at(-1)).toBe(LOCAL_ORIGIN)
  })
})
