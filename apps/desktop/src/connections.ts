import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** A tnega server the app can show instead of this computer's own host. */
export interface ServerConnection {
  id: string
  label: string
  /** The server's origin, `https://tnega.example.com`; no path. */
  url: string
}

/**
 * Where the window points. `local` is this computer: the app's own host,
 * which keeps running (and keeps its sessions and routines) whichever is shown.
 */
export interface Connections {
  active: 'local' | string
  servers: ServerConnection[]
}

export const LOCAL: Connections = { active: 'local', servers: [] }

export class ConnectionError extends Error {}

/**
 * A server address as the person typed it, reduced to its origin. HTTPS, or
 * plain HTTP only to this computer or a private network address, since the
 * sign-in password and every session cross it.
 */
export function serverOrigin(input: string): string {
  const typed = input.trim()
  if (!typed) throw new ConnectionError('Enter the server address')
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(typed) ? typed : `https://${typed}`)
  } catch {
    throw new ConnectionError('That is not a web address')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ConnectionError('Use an https:// address')
  if (url.username || url.password) throw new ConnectionError('Leave the user name and password out of the address')
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    throw new ConnectionError('Use https:// for a server on the internet; plain http:// only works on this computer or a private network')
  }
  return url.origin
}

/** Loopback, private IPv4 ranges, IPv6 unique-local and `.local` names: places plain HTTP stays inside. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || /^f[cd][0-9a-f]{2}:/u.test(host)) return true
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a = 0, b = 0] = parts
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
}

function parseServer(value: unknown): ServerConnection | undefined {
  if (!value || typeof value !== 'object') return undefined
  const id = Reflect.get(value, 'id')
  const label = Reflect.get(value, 'label')
  const url = Reflect.get(value, 'url')
  if (typeof id !== 'string' || !id || typeof label !== 'string' || typeof url !== 'string') return undefined
  try {
    return { id, label: label.trim() || new URL(url).host, url: serverOrigin(url) }
  } catch {
    return undefined
  }
}

/** The saved connections; anything unreadable falls back to this computer alone. */
export function readConnections(file: string): Connections {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!value || typeof value !== 'object') return LOCAL
    const listed: unknown = Reflect.get(value, 'servers')
    const servers = Array.isArray(listed) ? listed.map(parseServer).filter(server => server !== undefined) : []
    const active: unknown = Reflect.get(value, 'active')
    return { active: typeof active === 'string' && servers.some(server => server.id === active) ? active : 'local', servers }
  } catch {
    return LOCAL
  }
}

export function saveConnections(file: string, connections: Connections): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(connections, null, 2) + '\n', 'utf8')
  renameSync(`${file}.tmp`, file)
}

/** Add a server (or rename one already saved at that origin); it does not become active. */
export function addServer(connections: Connections, label: string, url: string): { connections: Connections; server: ServerConnection } {
  const origin = serverOrigin(url)
  const name = label.trim() || new URL(origin).host
  const existing = connections.servers.find(server => server.url === origin)
  if (existing) {
    const server = { ...existing, label: name }
    return { connections: { ...connections, servers: connections.servers.map(entry => entry.id === existing.id ? server : entry) }, server }
  }
  const server = { id: randomUUID(), label: name, url: origin }
  return { connections: { ...connections, servers: [...connections.servers, server] }, server }
}

/** Forget a server; removing the active one points the window back at this computer. */
export function removeServer(connections: Connections, id: string): Connections {
  return {
    active: connections.active === id ? 'local' : connections.active,
    servers: connections.servers.filter(server => server.id !== id),
  }
}

export function useConnection(connections: Connections, id: string): Connections {
  if (id !== 'local' && !connections.servers.some(server => server.id === id)) throw new ConnectionError('No such server')
  return { ...connections, active: id }
}

export function activeServer(connections: Connections): ServerConnection | undefined {
  return connections.servers.find(server => server.id === connections.active)
}

/** How long adding a new server waits for `/api/info` before giving up. */
export const CHECK_TIMEOUT_MS = 10_000
/** How long startup or switching to a saved server waits before falling back. */
export const CONNECT_TIMEOUT_MS = 4_000
/** How long the window waits for a checked remote server's page to finish loading. */
export const LOAD_TIMEOUT_MS = 10_000

export interface CheckServerOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

/**
 * Whether an origin answers as a tnega host: `GET /api/info` names it, and its
 * protocol is one this app's pages can talk to. The page itself comes from the
 * server, so only a server too old to have `/api/info` is refused.
 */
export async function checkServer(origin: string, fetcher: typeof fetch, options: CheckServerOptions = {}): Promise<{ version?: string }> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? CHECK_TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    // No redirects: the address checked must be the one saved and trusted, not wherever it points.
    response = await fetcher(`${origin}/api/info`, { headers: { 'x-tnega-client': '1' }, redirect: 'error', signal })
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (timeout.aborted) throw new ConnectionError(`Could not reach ${origin}: timed out`)
    throw new ConnectionError(`Could not reach ${origin}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (response.url && new URL(response.url).origin !== origin) throw new ConnectionError(`${origin} sent the app to another address; add that address instead`)
  if (response.status === 404) throw new ConnectionError(`${origin} is not a tnega server, or its version is too old to connect to`)
  if (!response.ok) throw new ConnectionError(`${origin} answered ${response.status}`)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ConnectionError(`${origin} is not a tnega server`)
  }
  if (!body || typeof body !== 'object' || Reflect.get(body, 'name') !== 'tnega') throw new ConnectionError(`${origin} is not a tnega server`)
  const version: unknown = Reflect.get(body, 'version')
  return typeof version === 'string' ? { version } : {}
}
