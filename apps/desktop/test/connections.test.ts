import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { activeServer, addServer, checkServer, isPrivateHost, LOCAL, readConnections, removeServer, saveConnections, serverOrigin, useConnection } from '../src/connections.js'
import { pageTrust } from '../src/page-trust.js'

describe('server addresses', () => {
  test('keeps only the origin, and adds https:// when none is typed', () => {
    expect(serverOrigin(' tnega.example.com/some/page ')).toBe('https://tnega.example.com')
    expect(serverOrigin('https://tnega.example.com:8443/')).toBe('https://tnega.example.com:8443')
    expect(serverOrigin('http://192.168.1.20:3080')).toBe('http://192.168.1.20:3080')
    expect(serverOrigin('http://localhost:3080')).toBe('http://localhost:3080')
  })

  test('refuses plain http to the internet, other schemes and credentials in the address', () => {
    expect(() => serverOrigin('http://tnega.example.com')).toThrow(/https/)
    expect(() => serverOrigin('ftp://tnega.example.com')).toThrow(/https/)
    expect(() => serverOrigin('https://me:secret@tnega.example.com')).toThrow(/password/)
    expect(() => serverOrigin('')).toThrow(/address/)
  })

  test('knows private network hosts', () => {
    for (const host of ['127.0.0.1', '10.1.2.3', '172.16.0.4', '192.168.0.9', '100.64.0.1', '[::1]', 'box.local']) expect(isPrivateHost(host), host).toBe(true)
    for (const host of ['8.8.8.8', '172.32.0.1', 'tnega.example.com', '[2001:db8::1]']) expect(isPrivateHost(host), host).toBe(false)
  })
})

describe('saved connections', () => {
  test('this computer is the default; a server is added, chosen, renamed and forgotten', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tnega-connections-'))
    const file = join(dir, 'connections.json')
    try {
      expect(readConnections(file)).toEqual(LOCAL)
      const { connections: added, server } = addServer(LOCAL, '', 'tnega.example.com')
      expect(server).toMatchObject({ label: 'tnega.example.com', url: 'https://tnega.example.com' })
      expect(added.active).toBe('local')
      const chosen = useConnection(added, server.id)
      expect(activeServer(chosen)).toEqual(server)
      saveConnections(file, chosen)
      expect(readConnections(file)).toEqual(chosen)
      // The same origin again renames it instead of adding a second.
      const renamed = addServer(chosen, 'Team', 'https://tnega.example.com/')
      expect(renamed.connections.servers).toEqual([{ ...server, label: 'Team' }])
      // Forgetting the shown server goes back to this computer.
      expect(removeServer(renamed.connections, server.id)).toEqual(LOCAL)
      expect(() => useConnection(LOCAL, 'missing')).toThrow(/No such server/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('reads a damaged file as this computer alone, and drops entries it cannot trust', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tnega-connections-'))
    const file = join(dir, 'connections.json')
    try {
      writeFileSync(file, '{broken')
      expect(readConnections(file)).toEqual(LOCAL)
      writeFileSync(file, JSON.stringify({ active: 'gone', servers: [{ id: 'a', label: 'A', url: 'http://8.8.8.8' }, { id: 'b', label: '', url: 'https://b.example.com' }] }))
      expect(readConnections(file)).toEqual({ active: 'local', servers: [{ id: 'b', label: 'b.example.com', url: 'https://b.example.com' }] })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('checking a server', () => {
  test('accepts a host that names itself tnega and refuses anything else', async () => {
    const answer = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }))
    const ok = answer(200, { name: 'tnega', protocol: 1, version: '0.6.0', features: {} })
    await expect(checkServer('https://tnega.example.com', ok)).resolves.toEqual({ version: '0.6.0' })
    expect(ok).toHaveBeenCalledWith('https://tnega.example.com/api/info', expect.objectContaining({ headers: { 'x-tnega-client': '1' }, redirect: 'error' }))
    // A server whose answer came from somewhere else is not the server that was checked.
    const moved = vi.fn<typeof fetch>(async () => {
      const response = new Response(JSON.stringify({ name: 'tnega' }), { status: 200 })
      Object.defineProperty(response, 'url', { value: 'http://127.0.0.1:3080/api/info' })
      return response
    })
    await expect(checkServer('https://evil.example.com', moved)).rejects.toThrow(/another address/)
    await expect(checkServer('https://x.example.com', answer(200, { name: 'other' }))).rejects.toThrow(/not a tnega server/)
    await expect(checkServer('https://x.example.com', answer(404, {}))).rejects.toThrow(/too old/)
    await expect(checkServer('https://x.example.com', vi.fn<typeof fetch>(async () => { throw new Error('ENOTFOUND') }))).rejects.toThrow(/Could not reach/)
  })

  test('times out promptly with a clear message and respects external cancellation', async () => {
    const stalled = vi.fn<typeof fetch>((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true })
    }))
    await expect(checkServer('https://slow.example.com', stalled, { timeoutMs: 25 })).rejects.toThrow(/timed out/i)

    const controller = new AbortController()
    const pending = checkServer('https://slow.example.com', stalled, { timeoutMs: 10_000, signal: controller.signal })
    controller.abort(new Error('cancelled by user'))
    await expect(pending).rejects.toThrow(/cancelled by user/)
  })
})

describe('page trust', () => {
  test("hands the whole bridge only to this computer's page, a smaller one to the chosen server, and nothing to others", () => {
    const local = 'http://127.0.0.1:51234'
    const server = 'https://tnega.example.com'
    expect(pageTrust(`${local}/#project`, local, server)).toBe('local')
    expect(pageTrust(`${server}/sessions`, local, server)).toBe('server')
    expect(pageTrust('https://evil.example.com/', local, server)).toBe('none')
    expect(pageTrust(`${server}/`, local, undefined)).toBe('none')
    expect(pageTrust('file:///etc/passwd', '', undefined)).toBe('none')
    expect(pageTrust('not a url', local, server)).toBe('none')
  })
})
