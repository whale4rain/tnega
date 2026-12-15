import { ApiError, routedFetch } from './api'

/**
 * The memory screens' side of `@tnega/memory-routes` (docs/design/app.md, "Memory"). Two scopes
 * for now: `workspace` (this folder, or the project's) and `user` (you, everywhere).
 */
export type MemoryScopeId = 'workspace' | 'user'

/** The always-loaded core of a scope. */
export const MEMORY_CORE = 'MEMORY.md'
/** How long the core may grow (the memory prompt asks for at most 3,000 characters). */
export const MEMORY_CORE_LIMIT = 3000

export interface MemoryFileInfo {
  path: string
  /** One line saying when to read the file. */
  description: string
  /** YYYY-MM-DD. */
  updated?: string
  /** Written by a background writer from a fact no person stated. */
  unverified?: boolean
  size: number
}

export interface MemoryScopeView {
  scope: MemoryScopeId
  core: string
  files: MemoryFileInfo[]
}

export interface MemoryFile {
  scope: MemoryScopeId
  path: string
  text: string
  description: string
  body: string
  updated?: string
  unverified?: boolean
}

export interface MemoryChange {
  /** ISO time; with `path` it names the change. */
  at: string
  /** `user`, `agent`, `compaction`, `dream`, or another writer's name. */
  by: string
  op: 'create' | 'write' | 'edit' | 'delete' | 'restore'
  path: string
  before: string | null
  after: string | null
  restorable: boolean
}

async function call<T>(path: string, workspace: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const url = `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ workspace }).toString()}`
  const response = await routedFetch(url, {
    method: init.method ?? 'GET',
    headers: {
      'x-tnega-client': '1',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`.trim()
    try {
      const body: unknown = await response.json()
      const error = body && typeof body === 'object' ? Reflect.get(body, 'error') : undefined
      if (typeof error === 'string' && error) message = error
    } catch {
      // Keep the status line.
    }
    throw new ApiError(response.status, message)
  }
  const data: T = await response.json()
  return data
}

const query = (params: Record<string, string | number | undefined>) => {
  const entries = Object.entries(params).flatMap(([key, value]) => value === undefined ? [] : [[key, String(value)]])
  return new URLSearchParams(entries).toString()
}

export const memoryApi = {
  scopes: (workspace: string) => call<{ scopes: MemoryScopeView[] }>('/api/memory', workspace),
  file: (workspace: string, scope: MemoryScopeId, path: string) =>
    call<MemoryFile>(`/api/memory/file?${query({ scope, path })}`, workspace),
  save: (workspace: string, scope: MemoryScopeId, path: string, body: string, description?: string) =>
    call<{ ok: true }>('/api/memory/file', workspace, { method: 'PUT', body: { scope, path, body, ...(description !== undefined ? { description } : {}) } }),
  remove: (workspace: string, scope: MemoryScopeId, path: string) =>
    call<{ ok: true }>(`/api/memory/file?${query({ scope, path })}`, workspace, { method: 'DELETE' }),
  history: (workspace: string, scope: MemoryScopeId, options: { path?: string; limit?: number } = {}) =>
    call<{ entries: MemoryChange[] }>(`/api/memory/history?${query({ scope, path: options.path, limit: options.limit })}`, workspace),
  restore: (workspace: string, scope: MemoryScopeId, path: string, at: string) =>
    call<{ ok: true }>('/api/memory/restore', workspace, { method: 'POST', body: { scope, path, at } }),
}

/** Who made a change, in words (app.md, "Memory"): you, the agent, Compaction, Dreaming, or a thread's name. */
export function authorName(by: string): string {
  switch (by) {
    case 'user': return 'You'
    case 'agent': return 'Agent'
    case 'compaction': return 'Compaction'
    case 'dream': return 'Dreaming'
    default: return by
  }
}

/** What a change did, as a short phrase after its author. */
export function changeText(change: MemoryChange): string {
  switch (change.op) {
    case 'create': return `created ${change.path}`
    case 'delete': return `deleted ${change.path}`
    case 'restore': return `restored ${change.path}`
    default: return `edited ${change.path}`
  }
}

/** A YYYY-MM-DD or ISO time as the sidebar's short words: "today", "2h", "12-13". */
export function memoryWhen(value: string | undefined, now = Date.now()): string {
  if (!value) return ''
  const at = Date.parse(value.length === 10 ? `${value}T00:00:00` : value)
  if (Number.isNaN(at)) return value
  const minutes = Math.floor((now - at) / 60_000)
  if (value.length === 10) {
    const day = new Date(at).toDateString()
    return day === new Date(now).toDateString() ? 'today' : value.slice(5)
  }
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`
  return new Date(at).toISOString().slice(5, 10)
}
