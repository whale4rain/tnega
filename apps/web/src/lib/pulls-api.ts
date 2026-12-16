import { ApiError, routedFetch } from './api'

/**
 * Pull requests on GitHub, through the host's `/api/pulls` routes
 * (docs/design/app.md, "GitHub"). The shapes mirror `@tnega/pulls`; the host
 * uses the person's own GitHub key and acts only when they press something.
 */

export type PullState = 'open' | 'draft' | 'merged' | 'closed'

export interface PullCheck {
  name: string
  status: 'passed' | 'failed' | 'running' | 'skipped'
  seconds?: number
  summary?: string
  url?: string
}

export interface PullComment {
  id: number
  author: string
  body: string
  at: string
}

export interface PullThread {
  id: string
  path?: string
  line?: number
  resolved: boolean
  comments: PullComment[]
}

export interface PullReview {
  author: string
  state: 'approved' | 'changes' | 'commented'
  at: string
}

export interface PullReadiness {
  ready: boolean
  reasons: string[]
}

export interface PullFile {
  path: string
  status: 'added' | 'removed' | 'modified' | 'renamed'
  additions: number
  deletions: number
  patch?: string
}

export type PullVerdict = 'comment' | 'approve' | 'request-changes'

/** Notes tnega drafted with `draft_review`: shown beside the diff, never posted by tnega. */
export interface DraftReview {
  url: string
  summary: string
  notes: Array<{ path: string; line: number; body: string }>
}

export interface PullDetail {
  url: string
  repo: string
  number: number
  title: string
  summary: string
  author: string
  state: PullState
  head: string
  base: string
  files: number
  additions: number
  deletions: number
  mine: boolean
  checks: PullCheck[]
  threads: PullThread[]
  reviews: PullReview[]
  requested: string[]
  readiness: PullReadiness
  autoMerge: boolean
}

export interface PullListItem {
  url: string
  repo: string
  number: number
  title: string
  author: string
  state: PullState
  relation: 'mine' | 'review'
  updatedAt: string
  checks: { failed: number; running: number; total: number }
  changesRequestedBy?: string
  approved: boolean
  autoMerge: boolean
  readiness: PullReadiness
}

export type PullMergeMethod = 'squash' | 'merge' | 'rebase'

async function call<T>(path: string, workspace: string, body?: unknown): Promise<T> {
  const url = `${path}${path.includes('?') ? '&' : '?'}${new URLSearchParams({ workspace }).toString()}`
  const response = await routedFetch(url, {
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
  const data: T = await response.json()
  return data
}

export const pullsApi = {
  list: (workspace: string) => call<{ pulls: PullListItem[] }>('/api/pulls', workspace),
  view: (workspace: string, url: string) => call<PullDetail>(`/api/pulls/view?${new URLSearchParams({ url }).toString()}`, workspace),
  files: (workspace: string, url: string) => call<{ files: PullFile[] }>(`/api/pulls/files?${new URLSearchParams({ url }).toString()}`, workspace),
  review: (workspace: string, url: string, review: { verdict: PullVerdict; body: string; comments: Array<{ path: string; line: number; body: string }> }) =>
    call<{ ok: true }>('/api/pulls/review', workspace, { url, ...review }),
  merge: (workspace: string, url: string, method: PullMergeMethod = 'squash') => call<{ ok: true }>('/api/pulls/merge', workspace, { url, method }),
  mergeWhenReady: (workspace: string, url: string, on: boolean) => call<{ ok: true }>('/api/pulls/auto-merge', workspace, { url, on, method: 'squash' }),
  close: (workspace: string, url: string) => call<{ ok: true }>('/api/pulls/close', workspace, { url }),
  reply: (workspace: string, url: string, commentId: number, body: string) => call<{ ok: true }>('/api/pulls/reply', workspace, { url, commentId, body }),
  resolve: (workspace: string, url: string, threadId: string) => call<{ ok: true }>('/api/pulls/resolve', workspace, { url, threadId }),
}

/** `https://github.com/<owner>/<repo>/pull/<n>` anywhere in `text`; the last one wins. */
export function lastPullUrl(text: string): string | undefined {
  const found = text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/giu)
  return found?.at(-1)
}

/** "42s", "1m 50s", "3m". */
export function duration(seconds: number | undefined): string {
  if (seconds === undefined) return ''
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest ? `${minutes}m ${String(rest).padStart(2, '0')}s` : `${minutes}m`
}

/** Whether a pull request is waiting on the person (app.md: the rust dot). */
export function pullNeedsYou(item: Pick<PullListItem, 'relation' | 'checks' | 'changesRequestedBy' | 'readiness' | 'autoMerge'>): boolean {
  if (item.relation === 'review') return true
  if (item.autoMerge) return false
  return item.checks.failed > 0 || item.changesRequestedBy !== undefined || item.readiness.ready
}

/** The grey line under a list row: what stands between it and a merge. */
export function pullLine(item: PullListItem): string {
  if (item.relation === 'review') return `by ${item.author} · your review is requested`
  if (item.autoMerge && !item.readiness.ready) return 'Merges when ready'
  const parts: string[] = []
  if (item.changesRequestedBy) parts.push(`Changes requested by ${item.changesRequestedBy}`)
  else if (item.approved) parts.push('Approved')
  if (item.checks.failed) parts.push(item.checks.failed === 1 ? '1 check failing' : `${item.checks.failed} checks failing`)
  else if (item.checks.running) parts.push('checks running')
  else if (item.checks.total) parts.push('all checks passed')
  if (!parts.length) parts.push(item.state === 'draft' ? 'Draft' : 'Waiting for review')
  return parts.join(' · ')
}

/** The arguments of a `draft_review` call, when they hold a usable draft. */
export function draftReviewOf(args: unknown): DraftReview | undefined {
  if (!args || typeof args !== 'object') return undefined
  const url: unknown = Reflect.get(args, 'url')
  const summary: unknown = Reflect.get(args, 'summary')
  const notes: unknown = Reflect.get(args, 'notes')
  if (typeof url !== 'string' || !lastPullUrl(url)) return undefined
  const clean = Array.isArray(notes) ? notes.flatMap(note => {
    const path: unknown = note && typeof note === 'object' ? Reflect.get(note, 'path') : undefined
    const line: unknown = note && typeof note === 'object' ? Reflect.get(note, 'line') : undefined
    const body: unknown = note && typeof note === 'object' ? Reflect.get(note, 'body') : undefined
    return typeof path === 'string' && typeof line === 'number' && typeof body === 'string' ? [{ path, line, body }] : []
  }) : []
  return { url: lastPullUrl(url) ?? url, summary: typeof summary === 'string' ? summary : '', notes: clean }
}

/** One row of a unified diff, with its old and new line numbers. */
export interface DiffRow {
  kind: 'hunk' | 'add' | 'del' | 'ctx'
  text: string
  old?: number
  new?: number
}

/** A file's `@@` hunks as rows; lines outside a hunk are ignored. */
export function diffRows(patch: string): DiffRow[] {
  const rows: DiffRow[] = []
  let oldLine = 0
  let newLine = 0
  for (const line of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/u.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      rows.push({ kind: 'hunk', text: (hunk[3] ?? '').trim() })
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', text: line.slice(1), new: newLine++ })
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', text: line.slice(1), old: oldLine++ })
    } else if (line.startsWith('\\')) {
      continue
    } else if (rows.length) {
      rows.push({ kind: 'ctx', text: line.slice(1), old: oldLine++, new: newLine++ })
    }
  }
  return rows
}
