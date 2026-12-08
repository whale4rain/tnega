import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { MIGRATE_ATTEMPTS, migrateConnections, readSavedServers } from '../src/connections.js'
import { pageTrust } from '../src/page-trust.js'

const local = 'http://127.0.0.1:51234'
let dir = ''
let file = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tnega-connections-'))
  file = join(dir, 'connections.json')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function save(servers: unknown[]) {
  writeFileSync(file, JSON.stringify({ active: 'a', servers }))
}

describe('servers saved by the old Connection setting', () => {
  test('reads the saved servers, and none from a missing or damaged file', () => {
    expect(readSavedServers(file)).toEqual([])
    writeFileSync(file, '{broken')
    expect(readSavedServers(file)).toEqual([])
    save([{ id: 'a', label: ' Team ', url: 'https://team.example.com/' }, { id: 'b', url: 'ftp://x.example.com' }, { id: 'c' }])
    expect(readSavedServers(file)).toEqual([{ label: 'Team', url: 'https://team.example.com' }])
  })

  test("links each one in this computer's host, then sets the file aside", async () => {
    save([{ id: 'a', label: 'Team', url: 'https://team.example.com' }, { id: 'b', label: '', url: 'https://lab.example.com' }])
    const fetcher = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }))
    await expect(migrateConnections({ file, localOrigin: local, fetcher })).resolves.toBe('moved')
    expect(fetcher).toHaveBeenCalledTimes(2)
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(url).toBe(`${local}/api/servers`)
    expect(init).toMatchObject({ method: 'POST', headers: { 'x-tnega-client': '1' } })
    expect(JSON.parse(String(init?.body))).toEqual({ url: 'https://team.example.com', label: 'Team' })
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({ url: 'https://lab.example.com' })
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}.moved`)).toBe(true)
  })

  test('keeps only the servers still waiting for the next start, and lets go after a few starts', async () => {
    save([{ id: 'a', label: 'Team', url: 'https://team.example.com' }, { id: 'b', label: 'Gone', url: 'https://gone.example.com' }])
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => String(init?.body).includes('gone')
      ? new Response('{"error":"Could not reach"}', { status: 502 })
      : new Response('{}', { status: 200 }))
    await expect(migrateConnections({ file, localOrigin: local, fetcher })).resolves.toBe('retry')
    // The one that moved is not posted again, so removing it in Settings → Servers sticks.
    expect(readSavedServers(file)).toEqual([{ label: 'Gone', url: 'https://gone.example.com' }])
    const offline = vi.fn<typeof fetch>(async () => { throw new Error('ECONNREFUSED') })
    for (let start = 2; start < MIGRATE_ATTEMPTS; start++) {
      await expect(migrateConnections({ file, localOrigin: local, fetcher: offline })).resolves.toBe('retry')
    }
    await expect(migrateConnections({ file, localOrigin: local, fetcher: offline })).resolves.toBe('moved')
    expect(existsSync(file)).toBe(false)
  })

  test('a guard on this computer (403) is not taken as the server being refused', async () => {
    save([{ id: 'a', label: 'Team', url: 'https://team.example.com' }])
    const guarded = vi.fn<typeof fetch>(async () => new Response('{}', { status: 403 }))
    await expect(migrateConnections({ file, localOrigin: local, fetcher: guarded })).resolves.toBe('retry')
    expect(existsSync(file)).toBe(true)
  })

  test('drops a server the host refuses, and does nothing without a file', async () => {
    save([{ id: 'a', label: 'Old', url: 'https://old.example.com' }])
    const refused = vi.fn<typeof fetch>(async () => new Response('{"error":"not a tnega server"}', { status: 400 }))
    await expect(migrateConnections({ file, localOrigin: local, fetcher: refused })).resolves.toBe('moved')
    expect(existsSync(file)).toBe(false)
    const fetcher = vi.fn<typeof fetch>()
    await expect(migrateConnections({ file, localOrigin: local, fetcher })).resolves.toBe('none')
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('page trust', () => {
  test("hands the bridge only to this computer's page and nothing to any other", () => {
    expect(pageTrust(`${local}/#project`, local)).toBe('local')
    expect(pageTrust('https://tnega.example.com/sessions', local)).toBe('none')
    expect(pageTrust('https://evil.example.com/', local)).toBe('none')
    expect(pageTrust('file:///etc/passwd', '')).toBe('none')
    expect(pageTrust('not a url', local)).toBe('none')
  })
})
