import { readFileSync, renameSync } from 'node:fs'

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
}

/**
 * Link each saved server in this computer's host. Linking checks the server
 * answers, so one that is down now (or a host error) keeps the file for the
 * next start; a server the host refuses (not a tnega server, plain http on
 * the internet) is dropped. Linking the same address twice renames it, so a
 * retry never doubles a server. The person still signs in, under Settings → Servers.
 */
export async function migrateConnections(options: MigrateOptions): Promise<'none' | 'moved' | 'retry'> {
  const servers = readSavedServers(options.file)
  let retry = false
  for (const server of servers) {
    try {
      const response = await options.fetcher(`${options.localOrigin}/api/servers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tnega-client': '1' },
        body: JSON.stringify({ url: server.url, ...(server.label ? { label: server.label } : {}) }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok && (response.status >= 500 || response.status === 404)) retry = true
    } catch {
      retry = true
    }
  }
  if (retry) return 'retry'
  if (servers.length === 0) return 'none'
  try {
    renameSync(options.file, `${options.file}.moved`)
  } catch {
    // Linking again next start only renames what is already linked.
  }
  return 'moved'
}
