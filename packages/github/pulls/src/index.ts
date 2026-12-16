import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    pulls: PullsService
  }
}

/** Where a pull request stands. */
export type PullState = 'open' | 'draft' | 'merged' | 'closed'

/** One check on the head commit, as a row shows it. */
export interface PullCheck {
  name: string
  status: 'passed' | 'failed' | 'running' | 'skipped'
  /** How long it ran, when it finished. */
  seconds?: number
  /** A short line from the check: its title or description. */
  summary?: string
  /** Its page on the forge, where the log is. */
  url?: string
}

export interface PullComment {
  id: number
  author: string
  body: string
  at: string
}

/** A review thread: a comment on a line and its replies. */
export interface PullThread {
  /** The forge's id, used to resolve it. */
  id: string
  path?: string
  line?: number
  resolved: boolean
  comments: PullComment[]
}

export type PullReviewState = 'approved' | 'changes' | 'commented'

export interface PullReview {
  author: string
  state: PullReviewState
  at: string
}

/** Whether it can merge now, and if not, why, in a few words each. */
export interface PullReadiness {
  ready: boolean
  reasons: string[]
}

/** One changed file, with its unified diff hunk text when the forge sends one. */
export interface PullFile {
  path: string
  status: 'added' | 'removed' | 'modified' | 'renamed'
  additions: number
  deletions: number
  /** The `@@` hunks; missing for binary or very large files. */
  patch?: string
}

export interface PullDetail {
  url: string
  repo: string
  number: number
  title: string
  /** The description's first paragraph, as plain text. */
  summary: string
  author: string
  state: PullState
  head: string
  base: string
  files: number
  additions: number
  deletions: number
  /** True when the person asking opened it. */
  mine: boolean
  checks: PullCheck[]
  threads: PullThread[]
  reviews: PullReview[]
  /** People and teams asked to review who have not answered yet. */
  requested: string[]
  readiness: PullReadiness
  /** "Merge when ready" is on: the forge merges once it is ready. */
  autoMerge: boolean
}

/** Which list on Home an entry belongs to. */
export type PullRelation = 'mine' | 'review'

export interface PullListItem {
  url: string
  repo: string
  number: number
  title: string
  author: string
  state: PullState
  relation: PullRelation
  updatedAt: string
  checks: { failed: number; running: number; total: number }
  /** Who asked for changes, if anyone did and has not approved since. */
  changesRequestedBy?: string
  approved: boolean
  autoMerge: boolean
  readiness: PullReadiness
}

export type PullMergeMethod = 'squash' | 'merge' | 'rebase'

export type PullVerdict = 'comment' | 'approve' | 'request-changes'

/** A line comment in a submitted review. */
export interface PullDraftComment {
  path: string
  line: number
  body: string
}

/** The caller's own credentials for one request. */
export interface PullAuth {
  token: string
}

export class PullsError extends Error {
  constructor(
    message: string,
    readonly code: 'PULLS_NOT_FOUND' | 'PULLS_FORBIDDEN' | 'PULLS_INVALID' | 'PULLS_UNAVAILABLE',
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'PullsError'
  }
}

/** `https://github.com/<owner>/<repo>/pull/<n>` → its parts; anything else is not a pull request link. */
export function parsePullUrl(url: string): { owner: string; repo: string; number: number } | undefined {
  const match = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/iu.exec(url.trim())
  if (!match?.[1] || !match[2] || !match[3]) return undefined
  const owner = match[1]
  const repo = match[2]
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return undefined
  const number = Number(match[3])
  if (!Number.isSafeInteger(number) || number <= 0) return undefined
  return { owner, repo, number }
}

/**
 * Whether a pull request can merge, from what any forge tells: its state,
 * checks, reviews and conflicts. Reasons are short and in the order a person
 * fixes them.
 */
export function readinessOf(input: {
  state: PullState
  checks: readonly PullCheck[]
  changesRequested: boolean
  approved: boolean
  reviewRequired: boolean
  conflicts: boolean
}): PullReadiness {
  if (input.state === 'merged') return { ready: false, reasons: ['Merged'] }
  if (input.state === 'closed') return { ready: false, reasons: ['Closed'] }
  const reasons: string[] = []
  if (input.state === 'draft') reasons.push('Draft')
  if (input.conflicts) reasons.push('Has conflicts')
  const failed = input.checks.filter(check => check.status === 'failed').length
  const running = input.checks.filter(check => check.status === 'running').length
  if (failed) reasons.push(failed === 1 ? '1 check failing' : `${failed} checks failing`)
  else if (running) reasons.push(running === 1 ? '1 check running' : `${running} checks running`)
  if (input.changesRequested) reasons.push('Changes requested')
  else if (input.reviewRequired && !input.approved) reasons.push('Needs approval')
  return { ready: reasons.length === 0, reasons }
}

/**
 * Pull requests on a forge, for one person at a time: every call takes the
 * asker's own token, and nothing here acts unless a person asked.
 */
export abstract class PullsService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'pulls')
  }

  /** Open pull requests the person opened or is asked to review, newest change first. */
  abstract list(auth: PullAuth, signal?: AbortSignal): Promise<PullListItem[]>
  abstract view(auth: PullAuth, url: string, signal?: AbortSignal): Promise<PullDetail>
  abstract files(auth: PullAuth, url: string, signal?: AbortSignal): Promise<PullFile[]>
  abstract merge(auth: PullAuth, url: string, method: PullMergeMethod): Promise<void>
  /** Let the forge merge it once it is ready; `false` turns that off. */
  abstract mergeWhenReady(auth: PullAuth, url: string, on: boolean, method: PullMergeMethod): Promise<void>
  abstract close(auth: PullAuth, url: string): Promise<void>
  abstract reply(auth: PullAuth, url: string, commentId: number, body: string): Promise<void>
  abstract resolve(auth: PullAuth, url: string, threadId: string, resolved: boolean): Promise<void>
  abstract review(auth: PullAuth, url: string, review: { verdict: PullVerdict; body: string; comments: PullDraftComment[] }): Promise<void>
}
