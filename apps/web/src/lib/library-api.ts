import { ApiError, routedFetch } from './api'

/**
 * A task's artifacts through the host's `/api/artifacts` routes
 * (docs/design/app.md, "Artifacts"). The shapes mirror `@tnega/library`.
 */

export interface LibraryVersion {
  version: number
  hash: string
  size: number
  mediaType: string
  at: string
  by: 'agent' | 'user'
  note?: string
}

export interface LibraryArtifact {
  id: string
  title: string
  sessionId?: string
  createdAt: string
  updatedAt: string
  versions: LibraryVersion[]
}

function withWorkspace(path: string, workspace: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ workspace }).toString()}`
}

async function send(path: string, workspace: string, body?: unknown): Promise<Response> {
  const response = await routedFetch(withWorkspace(path, workspace), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-tnega-client': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`.trim()
    try {
      const answer: unknown = await response.json()
      const error = answer && typeof answer === 'object' ? Reflect.get(answer, 'error') : undefined
      if (typeof error === 'string' && error) message = error
    } catch {
      // Keep the status line.
    }
    throw new ApiError(response.status, message)
  }
  return response
}

async function json<T>(path: string, workspace: string, body?: unknown): Promise<T> {
  const data: T = await (await send(path, workspace, body)).json()
  return data
}

export const libraryApi = {
  list: (workspace: string) => json<{ artifacts: LibraryArtifact[] }>('/api/artifacts', workspace),
  item: (workspace: string, id: string) => json<LibraryArtifact>(`/api/artifacts/item?${new URLSearchParams({ id }).toString()}`, workspace),
  blob: async (workspace: string, id: string, version?: number): Promise<Blob> =>
    (await send(`/api/artifacts/content?${new URLSearchParams({ id, ...(version ? { version: String(version) } : {}) }).toString()}`, workspace)).blob(),
  text: async (workspace: string, id: string, version?: number): Promise<string> =>
    (await send(`/api/artifacts/content?${new URLSearchParams({ id, ...(version ? { version: String(version) } : {}) }).toString()}`, workspace)).text(),
  restore: (workspace: string, id: string, version: number) =>
    json<{ artifact: LibraryArtifact; version: LibraryVersion }>('/api/artifacts/restore', workspace, { id, version }),
}

export function latest(artifact: LibraryArtifact): LibraryVersion | undefined {
  return artifact.versions.at(-1)
}

/** "now", "12 min ago", "3h ago", "Mon", "Dec 9". */
export function updatedWhen(iso: string, now = Date.now()): string {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return ''
  const minutes = Math.round((now - at) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const date = new Date(at)
  if (hours < 24 * 6) return date.toLocaleDateString(undefined, { weekday: 'short' })
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/**
 * The words added in `after` compared with `before`, as ranges over `after`'s
 * words: a longest-common-subsequence over words, small enough for a page.
 */
export function addedWords(before: string, after: string): Array<{ text: string; added: boolean }> {
  const a = before.split(/(\s+)/u)
  const b = after.split(/(\s+)/u)
  if (a.length * b.length > 4_000_000) return [{ text: after, added: false }]
  const rows = a.length + 1
  const cols = b.length + 1
  const table = new Uint32Array(rows * cols)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j] ? (table[(i + 1) * cols + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0)
    }
  }
  const parts: Array<{ text: string; added: boolean }> = []
  const push = (text: string, added: boolean) => {
    const last = parts.at(-1)
    if (last && (last.added === added || !text.trim())) last.text += text
    else parts.push({ text, added })
  }
  let i = 0
  let j = 0
  while (j < b.length) {
    if (i < a.length && a[i] === b[j]) { push(b[j] ?? '', false); i++; j++ }
    else if (i < a.length && (table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) i++
    else { push(b[j] ?? '', true); j++ }
  }
  return parts
}
