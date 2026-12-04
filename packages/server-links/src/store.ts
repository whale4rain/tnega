import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * A tnega server this computer's host is linked to. Its sessions show next to
 * this computer's own; the host signs in for the person and keeps the token,
 * so the token never reaches a page.
 */
export interface ServerLink {
  id: string
  label: string
  /** The server's origin, `https://tnega.example.com`; no path. */
  url: string
  /** The server asks people to sign in (its `/api/info` names `signIn`). */
  signIn: boolean
  /** A client device token for this server, once signed in. */
  token?: string
  /** Who signed in, for the list. */
  login?: string
  /** The server's workspaces for this person when last seen, so its groups stay while it is away. */
  workspaces?: string[]
  defaultWorkspace?: string
}

export class LinkError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

/**
 * A server address as the person typed it, reduced to its origin. HTTPS, or
 * plain HTTP only to this computer or a private network address, since the
 * sign-in password and every session cross it. (Same rule as the desktop
 * app's Connection setting.)
 */
export function serverOrigin(input: string): string {
  const typed = input.trim()
  if (!typed) throw new LinkError(400, 'Enter the server address')
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(typed) ? typed : `https://${typed}`)
  } catch {
    throw new LinkError(400, 'That is not a web address')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new LinkError(400, 'Use an https:// address')
  if (url.username || url.password) throw new LinkError(400, 'Leave the user name and password out of the address')
  if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
    throw new LinkError(400, 'Use https:// for a server on the internet; plain http:// only works on this computer or a private network')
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

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined
}

function parseLink(value: unknown): ServerLink | undefined {
  if (!value || typeof value !== 'object') return undefined
  const id: unknown = Reflect.get(value, 'id')
  const label: unknown = Reflect.get(value, 'label')
  const url: unknown = Reflect.get(value, 'url')
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/u.test(id) || typeof url !== 'string') return undefined
  let origin: string
  try {
    origin = serverOrigin(url)
  } catch {
    return undefined
  }
  const token: unknown = Reflect.get(value, 'token')
  const login: unknown = Reflect.get(value, 'login')
  const workspaces = stringList(Reflect.get(value, 'workspaces'))
  const defaultWorkspace: unknown = Reflect.get(value, 'defaultWorkspace')
  return {
    id,
    label: typeof label === 'string' && label.trim() ? label.trim() : new URL(origin).host,
    url: origin,
    signIn: Reflect.get(value, 'signIn') !== false,
    ...(typeof token === 'string' && token ? { token } : {}),
    ...(typeof login === 'string' && login ? { login } : {}),
    ...(workspaces ? { workspaces } : {}),
    ...(typeof defaultWorkspace === 'string' && defaultWorkspace ? { defaultWorkspace } : {}),
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
}

/**
 * Windows briefly refuses a file another handle has open (a read overlapping
 * a rename): try again a few times before giving up.
 */
function retrying<T>(work: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return work()
    } catch (error) {
      const code = errorCode(error)
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
}

/**
 * The linked servers, in a file only this user can read (it holds their
 * tokens). Reads go to the file each time, so a second window or a CLI that
 * changed it is seen; anything unreadable counts as no servers.
 */
export class ServerLinkStore {
  constructor(readonly file: string) {}

  list(): ServerLink[] {
    let text: string
    try {
      text = retrying(() => readFileSync(this.file, 'utf8'))
    } catch (error) {
      // No file yet is no servers; any other failure must not be saved over as an empty list.
      if (errorCode(error) === 'ENOENT') return []
      throw error
    }
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return []
    }
    const listed: unknown = value && typeof value === 'object' ? Reflect.get(value, 'servers') : undefined
    return Array.isArray(listed) ? listed.map(parseLink).filter(link => link !== undefined) : []
  }

  get(id: string): ServerLink | undefined {
    return this.list().find(link => link.id === id)
  }

  private save(links: readonly ServerLink[]): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify({ servers: links }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    // A file left by an older umask keeps its mode through rename on some systems; set it again.
    try {
      chmodSync(temporary, 0o600)
    } catch {
      // Windows has no POSIX modes; the file is in the user's own profile.
    }
    retrying(() => renameSync(temporary, this.file))
  }

  /** Link a server, or rename the one already linked at that origin. */
  add(url: string, label: string, signIn: boolean): ServerLink {
    const origin = serverOrigin(url)
    const name = label.trim() || new URL(origin).host
    const links = this.list()
    const existing = links.find(link => link.url === origin)
    if (existing) {
      const renamed = { ...existing, label: name, signIn }
      this.save(links.map(link => link.id === existing.id ? renamed : link))
      return renamed
    }
    const link: ServerLink = { id: randomUUID(), label: name, url: origin, signIn }
    this.save([...links, link])
    return link
  }

  /** Change one link; a link removed meanwhile stays removed. */
  update(id: string, change: (link: ServerLink) => ServerLink): ServerLink | undefined {
    const links = this.list()
    const current = links.find(link => link.id === id)
    if (!current) return undefined
    const next = change(current)
    this.save(links.map(link => link.id === id ? next : link))
    return next
  }

  remove(id: string): boolean {
    const links = this.list()
    if (!links.some(link => link.id === id)) return false
    this.save(links.filter(link => link.id !== id))
    return true
  }
}

/** What a page may see of a link: never the token. */
export function publicLink(link: ServerLink) {
  return {
    id: link.id,
    label: link.label,
    url: link.url,
    signIn: link.signIn,
    signedIn: !link.signIn || Boolean(link.token),
    ...(link.login ? { login: link.login } : {}),
    ...(link.workspaces ? { workspaces: link.workspaces } : {}),
    ...(link.defaultWorkspace ? { defaultWorkspace: link.defaultWorkspace } : {}),
  }
}
