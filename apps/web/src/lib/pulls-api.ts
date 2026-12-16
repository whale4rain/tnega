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

export interface PullDetail {
  url: string
  repo: string
  number: number
  title: string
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
