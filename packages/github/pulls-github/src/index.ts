import type { Context } from '@tnega/core'
import {
  PullsError,
  PullsService,
  parsePullUrl,
  readinessOf,
  type PullAuth,
  type PullCheck,
  type PullDetail,
  type PullDraftComment,
  type PullFile,
  type PullListItem,
  type PullMergeMethod,
  type PullRelation,
  type PullReview,
  type PullReviewState,
  type PullState,
  type PullThread,
  type PullVerdict,
} from '@tnega/pulls'

export interface GitHubPullsConfig {
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch
  /** Defaults to `https://api.github.com`. */
  api?: string
}

const TIMEOUT_MS = 20_000

// ---- reading unknown JSON without casts ----

function at(value: unknown, ...path: string[]): unknown {
  let current = value
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = Reflect.get(current, key)
  }
  return current
}

function text(value: unknown, ...path: string[]): string | undefined {
  const found = at(value, ...path)
  return typeof found === 'string' ? found : undefined
}

function count(value: unknown, ...path: string[]): number | undefined {
  const found = at(value, ...path)
  return typeof found === 'number' ? found : undefined
}

function list(value: unknown, ...path: string[]): unknown[] {
  const found = at(value, ...path)
  return Array.isArray(found) ? found : []
}

// ---- GraphQL ----

const CHECKS = `
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 60) { nodes {
    __typename
    ... on CheckRun { name status conclusion startedAt completedAt detailsUrl title }
    ... on StatusContext { context state description targetUrl }
  } } } } } }`

const VIEW = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id url number title body isDraft state merged headRefName baseRefName changedFiles additions deletions
    author { login } reviewDecision mergeable autoMergeRequest { enabledAt }
    repository { nameWithOwner }
    ${CHECKS}
    reviewThreads(first: 60) { nodes { id isResolved path line comments(first: 30) { nodes { databaseId author { login } body createdAt } } } }
    latestReviews(first: 20) { nodes { author { login } state submittedAt } }
    reviewRequests(first: 10) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
  } }
}`

const SEARCH = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 30) { nodes { ... on PullRequest {
    url number title isDraft state merged updatedAt author { login } reviewDecision mergeable autoMergeRequest { enabledAt }
    repository { nameWithOwner }
    ${CHECKS}
    latestReviews(first: 10) { nodes { author { login } state submittedAt } }
  } } }
}`

const NODE_ID = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
}`

const RESOLVE = `mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`
const UNRESOLVE = `mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }`
const AUTO_ON = `mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $method }) { clientMutationId } }`
const AUTO_OFF = `mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }`

// ---- mapping ----

function stateOf(node: unknown): PullState {
  if (at(node, 'merged') === true || text(node, 'state') === 'MERGED') return 'merged'
  if (text(node, 'state') === 'CLOSED') return 'closed'
  return at(node, 'isDraft') === true ? 'draft' : 'open'
}

function seconds(from: string | undefined, to: string | undefined): number | undefined {
  if (!from || !to) return undefined
  const span = (Date.parse(to) - Date.parse(from)) / 1000
  return Number.isFinite(span) && span >= 0 ? Math.round(span) : undefined
}

export function checkOf(node: unknown): PullCheck | undefined {
  if (text(node, '__typename') === 'CheckRun') {
    const name = text(node, 'name')
    if (!name) return undefined
    const conclusion = text(node, 'conclusion')
    const status: PullCheck['status'] = text(node, 'status') !== 'COMPLETED' ? 'running'
      : conclusion === 'SUCCESS' || conclusion === 'NEUTRAL' ? 'passed'
      : conclusion === 'SKIPPED' || conclusion === 'CANCELLED' || conclusion === 'STALE' ? 'skipped'
      : 'failed'
    const took = seconds(text(node, 'startedAt'), text(node, 'completedAt'))
    const summary = text(node, 'title')
    const url = text(node, 'detailsUrl')
    return { name, status, ...(took !== undefined && status !== 'running' ? { seconds: took } : {}), ...(summary ? { summary } : {}), ...(url ? { url } : {}) }
  }
  if (text(node, '__typename') === 'StatusContext') {
    const name = text(node, 'context')
    if (!name) return undefined
    const state = text(node, 'state')
    const status: PullCheck['status'] = state === 'SUCCESS' ? 'passed' : state === 'PENDING' || state === 'EXPECTED' ? 'running' : 'failed'
    const summary = text(node, 'description')
    const url = text(node, 'targetUrl')
    return { name, status, ...(summary ? { summary } : {}), ...(url ? { url } : {}) }
  }
  return undefined
}

function checksOf(node: unknown): PullCheck[] {
  const commit = list(node, 'commits', 'nodes')[0]
  return list(commit, 'commit', 'statusCheckRollup', 'contexts', 'nodes').flatMap(each => checkOf(each) ?? [])
}

function reviewsOf(node: unknown): PullReview[] {
  return list(node, 'latestReviews', 'nodes').flatMap(each => {
    const raw = text(each, 'state')
    const state: PullReviewState | undefined = raw === 'APPROVED' ? 'approved' : raw === 'CHANGES_REQUESTED' ? 'changes' : raw === 'COMMENTED' ? 'commented' : undefined
    if (!state) return []
    return [{ author: text(each, 'author', 'login') ?? 'ghost', state, at: text(each, 'submittedAt') ?? '' }]
  })
}

function threadsOf(node: unknown): PullThread[] {
  return list(node, 'reviewThreads', 'nodes').flatMap(each => {
    const id = text(each, 'id')
    if (!id) return []
    const path = text(each, 'path')
    const line = count(each, 'line')
    const comments = list(each, 'comments', 'nodes').flatMap(comment => {
      const commentId = count(comment, 'databaseId')
      if (commentId === undefined) return []
      return [{ id: commentId, author: text(comment, 'author', 'login') ?? 'ghost', body: text(comment, 'body') ?? '', at: text(comment, 'createdAt') ?? '' }]
    })
    return [{ id, resolved: at(each, 'isResolved') === true, comments, ...(path ? { path } : {}), ...(line !== undefined ? { line } : {}) }]
  })
}

function readiness(node: unknown, state: PullState, checks: PullCheck[]) {
  const decision = text(node, 'reviewDecision')
  return readinessOf({
    state,
    checks,
    changesRequested: decision === 'CHANGES_REQUESTED',
    approved: decision === 'APPROVED',
    reviewRequired: decision === 'REVIEW_REQUIRED',
    conflicts: text(node, 'mergeable') === 'CONFLICTING',
  })
}

export function detailOf(node: unknown, viewer: string | undefined): PullDetail {
  const url = text(node, 'url')
  const number = count(node, 'number')
  if (!url || number === undefined) throw new PullsError('GitHub sent an unreadable pull request', 'PULLS_UNAVAILABLE')
  const state = stateOf(node)
  const checks = checksOf(node)
  const author = text(node, 'author', 'login') ?? 'ghost'
  return {
    url,
    repo: text(node, 'repository', 'nameWithOwner') ?? '',
    number,
    title: text(node, 'title') ?? '',
    summary: firstParagraph(text(node, 'body') ?? ''),
    author,
    state,
    head: text(node, 'headRefName') ?? '',
    base: text(node, 'baseRefName') ?? '',
    files: count(node, 'changedFiles') ?? 0,
    additions: count(node, 'additions') ?? 0,
    deletions: count(node, 'deletions') ?? 0,
    mine: viewer !== undefined && viewer === author,
    checks,
    threads: threadsOf(node),
    reviews: reviewsOf(node),
    requested: list(node, 'reviewRequests', 'nodes').flatMap(each => text(each, 'requestedReviewer', 'login') ?? text(each, 'requestedReviewer', 'name') ?? []),
    readiness: readiness(node, state, checks),
    autoMerge: at(node, 'autoMergeRequest') !== null && at(node, 'autoMergeRequest') !== undefined,
  }
}

export function listItemOf(node: unknown, relation: PullRelation): PullListItem | undefined {
  const url = text(node, 'url')
  const number = count(node, 'number')
  if (!url || number === undefined) return undefined
  const state = stateOf(node)
  const checks = checksOf(node)
  const reviews = reviewsOf(node)
  const changes = text(node, 'reviewDecision') === 'CHANGES_REQUESTED' ? reviews.find(review => review.state === 'changes')?.author : undefined
  return {
    url,
    repo: text(node, 'repository', 'nameWithOwner') ?? '',
    number,
    title: text(node, 'title') ?? '',
    author: text(node, 'author', 'login') ?? 'ghost',
    state,
    relation,
    updatedAt: text(node, 'updatedAt') ?? '',
    checks: {
      failed: checks.filter(check => check.status === 'failed').length,
      running: checks.filter(check => check.status === 'running').length,
      total: checks.length,
    },
    ...(changes ? { changesRequestedBy: changes } : {}),
    approved: text(node, 'reviewDecision') === 'APPROVED',
    autoMerge: at(node, 'autoMergeRequest') !== null && at(node, 'autoMergeRequest') !== undefined,
    readiness: readiness(node, state, checks),
  }
}

/** The first paragraph of a Markdown description, without HTML comments, headings or markup marks. */
export function firstParagraph(body: string): string {
  const paragraphs = body.replace(/<!--[\s\S]*?-->/gu, '').split(/\n\s*\n/u)
    .map(each => each.trim())
    .filter(each => each && !/^#{1,6}\s/u.test(each) && !/^_.*_$/u.test(each))
  const first = paragraphs[0] ?? ''
  const plain = first.replace(/\*\*|__|`/gu, '').replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').replace(/\s+/gu, ' ')
  return plain.length > 400 ? `${plain.slice(0, 399)}…` : plain
}

function fileOf(value: unknown): PullFile | undefined {
  const path = text(value, 'filename')
  if (!path) return undefined
  const raw = text(value, 'status')
  const status: PullFile['status'] = raw === 'added' || raw === 'removed' || raw === 'renamed' ? raw : 'modified'
  const patch = text(value, 'patch')
  return { path, status, additions: count(value, 'additions') ?? 0, deletions: count(value, 'deletions') ?? 0, ...(patch ? { patch } : {}) }
}

const METHODS: Record<PullMergeMethod, string> = { squash: 'SQUASH', merge: 'MERGE', rebase: 'REBASE' }
const VERDICTS: Record<PullVerdict, string> = { comment: 'COMMENT', approve: 'APPROVE', 'request-changes': 'REQUEST_CHANGES' }

/** GitHub's GraphQL API for reads and the few mutations REST lacks; REST for the rest. */
export class GitHubPullsService extends PullsService {
  private readonly get: typeof fetch
  private readonly api: string

  constructor(ctx: Context, config: GitHubPullsConfig = {}) {
    super(ctx)
    this.get = config.fetch ?? fetch
    this.api = (config.api ?? 'https://api.github.com').replace(/\/$/u, '')
  }

  private async call(auth: PullAuth, path: string, init: { method?: string; body?: unknown; signal?: AbortSignal | undefined } = {}): Promise<unknown> {
    const response = await this.get(`${this.api}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'tnega',
        authorization: `Bearer ${auth.token}`,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    })
    const raw = await response.text()
    let parsed: unknown
    try {
      parsed = raw ? JSON.parse(raw) : undefined
    } catch {
      parsed = undefined
    }
    if (!response.ok) {
      const message = text(parsed, 'message') ?? raw.slice(0, 200)
      const code = response.status === 404 ? 'PULLS_NOT_FOUND' : response.status === 401 || response.status === 403 ? 'PULLS_FORBIDDEN' : response.status === 405 || response.status === 409 || response.status === 422 ? 'PULLS_INVALID' : 'PULLS_UNAVAILABLE'
      throw new PullsError(`GitHub answered ${response.status}: ${message}`, code)
    }
    return parsed
  }

  private async graphql(auth: PullAuth, query: string, variables: Record<string, unknown>, signal?: AbortSignal, allowPartial = false): Promise<unknown> {
    const answer = await this.call(auth, '/graphql', { method: 'POST', body: { query, variables }, signal })
    const errors = list(answer, 'errors')
    const data = at(answer, 'data')
    if (errors.length && !(allowPartial && data !== undefined && data !== null)) {
      const message = text(errors[0], 'message') ?? 'GitHub could not answer'
      const type = text(errors[0], 'type')
      const code = type === 'NOT_FOUND' ? 'PULLS_NOT_FOUND'
        : type === 'FORBIDDEN' ? 'PULLS_FORBIDDEN'
        : type === 'UNPROCESSABLE' || type === 'VALIDATION_FAILED' ? 'PULLS_INVALID'
        : 'PULLS_UNAVAILABLE'
      throw new PullsError(message, code)
    }
    return data
  }

  private parts(url: string): { owner: string; repo: string; number: number } {
    const parts = parsePullUrl(url)
    if (!parts) throw new PullsError(`${url} is not a GitHub pull request`, 'PULLS_INVALID')
    return parts
  }

  private async nodeId(auth: PullAuth, url: string): Promise<string> {
    const { owner, repo, number } = this.parts(url)
    const data = await this.graphql(auth, NODE_ID, { owner, name: repo, number })
    const id = text(data, 'repository', 'pullRequest', 'id')
    if (!id) throw new PullsError(`${url} was not found`, 'PULLS_NOT_FOUND')
    return id
  }

  async list(auth: PullAuth, signal?: AbortSignal): Promise<PullListItem[]> {
    const search = async (q: string, relation: PullRelation) => {
      const data = await this.graphql(auth, SEARCH, { q }, signal, true)
      return list(data, 'search', 'nodes').flatMap(node => listItemOf(node, relation) ?? [])
    }
    const [mine, review] = await Promise.all([
      search('is:pr is:open archived:false author:@me sort:updated-desc', 'mine'),
      search('is:pr is:open archived:false review-requested:@me sort:updated-desc', 'review'),
    ])
    const seen = new Set(mine.map(item => item.url))
    return [...mine, ...review.filter(item => !seen.has(item.url))].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async view(auth: PullAuth, url: string, signal?: AbortSignal): Promise<PullDetail> {
    const { owner, repo, number } = this.parts(url)
    const data = await this.graphql(auth, VIEW, { owner, name: repo, number }, signal)
    const node = at(data, 'repository', 'pullRequest')
    if (!node) throw new PullsError(`${url} was not found`, 'PULLS_NOT_FOUND')
    return detailOf(node, text(data, 'viewer', 'login'))
  }

  async files(auth: PullAuth, url: string, signal?: AbortSignal): Promise<PullFile[]> {
    const { owner, repo, number } = this.parts(url)
    const files: PullFile[] = []
    for (let page = 1; page <= 10; page++) {
      const listed = await this.call(auth, `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`, { signal })
      const entries = Array.isArray(listed) ? listed : []
      files.push(...entries.flatMap(each => fileOf(each) ?? []))
      if (entries.length < 100) break
    }
    return files
  }

  async merge(auth: PullAuth, url: string, method: PullMergeMethod): Promise<void> {
    const { owner, repo, number } = this.parts(url)
    await this.call(auth, `/repos/${owner}/${repo}/pulls/${number}/merge`, { method: 'PUT', body: { merge_method: method } })
  }

  async mergeWhenReady(auth: PullAuth, url: string, on: boolean, method: PullMergeMethod): Promise<void> {
    const id = await this.nodeId(auth, url)
    if (on) await this.graphql(auth, AUTO_ON, { id, method: METHODS[method] })
    else await this.graphql(auth, AUTO_OFF, { id })
  }

  async close(auth: PullAuth, url: string): Promise<void> {
    const { owner, repo, number } = this.parts(url)
    await this.call(auth, `/repos/${owner}/${repo}/pulls/${number}`, { method: 'PATCH', body: { state: 'closed' } })
  }

  async reply(auth: PullAuth, url: string, commentId: number, body: string): Promise<void> {
    const { owner, repo, number } = this.parts(url)
    await this.call(auth, `/repos/${owner}/${repo}/pulls/${number}/comments/${commentId}/replies`, { method: 'POST', body: { body } })
  }

  async resolve(auth: PullAuth, _url: string, threadId: string, resolved: boolean): Promise<void> {
    await this.graphql(auth, resolved ? RESOLVE : UNRESOLVE, { id: threadId })
  }

  async review(auth: PullAuth, url: string, review: { verdict: PullVerdict; body: string; comments: PullDraftComment[] }): Promise<void> {
    const { owner, repo, number } = this.parts(url)
    const bodyText = review.body.trim() || (review.verdict === 'request-changes' && review.comments.length > 0 ? 'See inline comments.' : '')
    await this.call(auth, `/repos/${owner}/${repo}/pulls/${number}/reviews`, {
      method: 'POST',
      body: {
        event: VERDICTS[review.verdict],
        ...(bodyText ? { body: bodyText } : {}),
        comments: review.comments.map(comment => ({ path: comment.path, line: comment.line, side: 'RIGHT', body: comment.body })),
      },
    })
  }
}

/** Provides `ctx.pulls` on GitHub. */
export const githubPulls = {
  name: 'pulls-github',
  apply(ctx: Context, config: GitHubPullsConfig = {}): void {
    new GitHubPullsService(ctx, config)
  },
}
