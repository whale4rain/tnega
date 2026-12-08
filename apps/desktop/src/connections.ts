import { readFileSync, renameSync, writeFileSync } from 'node:fs'

/**
 * Servers saved by the old Settings → Connection, which switched the whole
 * window to one server. Servers now live in this computer's host (Settings →
 * Servers) and their sessions list next to this computer's, so the saved ones
 * move there once and the file is set aside.
 */
export interface SavedServer {
  label: string
  /** The server's origin, as the old setting saved it. */
  url: string
}

function parseServer(value: unknown): SavedServer | undefined {
  if (!value || typeof value !== 'object') return undefined
  const label = Reflect.get(value, 'label')
  const url = Reflect.get(value, 'url')
  if (typeof url !== 'string') return undefined
  try {
    const origin = new URL(url)
    if (origin.protocol !== 'https:' && origin.protocol !== 'http:') return undefined
    return { label: typeof label === 'string' ? label.trim() : '', url: origin.origin }
  } catch {
    return undefined
  }
}

/** The saved servers; a missing or unreadable file has none. */
export function readSavedServers(file: string): SavedServer[] {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const listed: unknown = value && typeof value === 'object' ? Reflect.get(value, 'servers') : undefined
    return Array.isArray(listed) ? listed.map(parseServer).filter(server => server !== undefined) : []
  } catch {
    return []
  }
}

export interface MigrateOptions {
  /** `connections.json` in the app's user data. */
  file: string
  /** This computer's host, `http://127.0.0.1:<port>`. */
  localOrigin: string
  fetcher: typeof fetch
  /** How long the whole move may hold up the window. */
  timeoutMs?: number
}

/** Starts a server that cannot be reached is tried on before it is let go. */
export const MIGRATE_ATTEMPTS = 3

function attemptsOf(file: string): number {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
    const attempts: unknown = value && typeof value === 'object' ? Reflect.get(value, 'migrateAttempts') : undefined
    return typeof attempts === 'number' && Number.isInteger(attempts) && attempts > 0 ? attempts : 0
  } catch {
    return 0
  }
}

/**
 * Link each saved server in this computer's host. Linking checks the server
 * answers, so one that is down now (or slow) stays in the file for the next
 * start, at most {@link MIGRATE_ATTEMPTS} starts; one the host refuses (400:
 * not a tnega server, plain http on the internet) is dropped. Only the servers
 * still waiting are written back, so a server the person removed after it
 * moved does not come back. The person still signs in, under Settings → Servers.
 */
export async function migrateConnections(options: MigrateOptions): Promise<'none' | 'moved' | 'retry'> {
  const servers = readSavedServers(options.file)
  if (servers.length === 0) return 'none'
  const signal = AbortSignal.timeout(options.timeoutMs ?? 5_000)
  const waiting: SavedServer[] = []
  for (const server of servers) {
    let done = false
    try {
      if (!signal.aborted) {
        const response = await options.fetcher(`${options.localOrigin}/api/servers`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-tnega-client': '1' },
          body: JSON.stringify({ url: server.url, ...(server.label ? { label: server.label } : {}) }),
          signal,
        })
        done = response.ok || response.status === 400
      }
    } catch {
      // Not reached in time, or the host is not answering: try again next start.
    }
    if (!done) waiting.push(server)
  }
  const attempts = attemptsOf(options.file) + 1
  if (waiting.length > 0 && attempts < MIGRATE_ATTEMPTS) {
    writeFileSync(options.file, JSON.stringify({ servers: waiting, migrateAttempts: attempts }, null, 2) + '\n', 'utf8')
    return 'retry'
  }
  try {
    renameSync(options.file, `${options.file}.moved`)
  } catch {
    // Linking again next start only renames what is already linked.
  }
  return 'moved'
}
