import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from '@tnega/core'
import type { ReplyPath, SignalEvent, SignalInput, SourceRecord, TopicRef, TopicState } from '@tnega/desk'
import type { OutgoingMessage, SendResult, SourceKind, WebhookRequest, WebhookResult } from '@tnega/desk-sources'

/**
 * The GitHub Source kind. One Source instance watches one repository:
 * comments and new issues become Signals on their issue or pull request
 * (the Topic), and replies are issue comments. It talks to GitHub's REST
 * API, so a test points the plugin's `apiBase` option at a mock server.
 *
 * Webhooks only: comments, reviews, opened issues and pull requests are
 * Signals; a pull request merged or closed and an issue closed or reopened
 * change their Topic's state (which ends the Works that own it); a failed
 * check run is a Signal from the CI app on each pull request it ran for.
 * Polling the notifications API for servers with no public URL comes later.
 */

export type GithubSourceConfig = {
  /** `owner/name`. */
  repo: string
  /** The account tnega writes as; its own comments are dropped, and `@account` addresses it. */
  account: string
}

export interface SourceGithubOptions {
  /** The token tnega writes with for this Source; the composition layer reads it from the secret store. */
  token(source: SourceRecord): Promise<string | undefined>
  /**
   * Where GitHub's REST API is: `https://api.github.com` by default. It is
   * the server's setting, never a Source's: whoever adds a Source must not
   * choose where the token is sent. Plain `http` only for a loopback address
   * (a test's mock server).
   */
  apiBase?: string
  fetch?: typeof fetch
}

export const GITHUB_API = 'https://api.github.com'

/** Checks the server's API address: HTTPS, or HTTP on a loopback address for tests. */
export function githubApiBase(value: string | undefined): string {
  const base = (value?.trim() || GITHUB_API).replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new TypeError(`the GitHub API address ${base} is not a URL`)
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new TypeError('the GitHub API address must use https (http only on a loopback address)')
  }
  return base
}

export const GITHUB_KIND = 'github'

type Obj = Record<string, unknown>

function obj(value: unknown): Obj | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined
}

function str(o: Obj | undefined, key: string): string | undefined {
  const value = o?.[key]
  return typeof value === 'string' ? value : undefined
}

function num(o: Obj | undefined, key: string): number | undefined {
  const value = o?.[key]
  return typeof value === 'number' ? value : undefined
}

export function githubConfig(value: unknown): GithubSourceConfig {
  const input = obj(value)
  const repo = str(input, 'repo')?.trim()
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new TypeError('repo must be owner/name')
  const account = str(input, 'account')?.trim().replace(/^@/, '')
  if (!account || !/^[A-Za-z0-9-]+(\[bot\])?$/.test(account)) throw new TypeError('account must be the GitHub login tnega writes as')
  // Anything else in the input (an `apiBase`, say) is dropped: the server decides where tokens go.
  return { repo, account }
}

/** Checks `X-Hub-Signature-256` against the Source's own secret. */
export function validSignature(secret: string, body: Uint8Array, header: string | undefined): boolean {
  if (!header?.startsWith('sha256=')) return false
  const expected = Buffer.from(createHmac('sha256', secret).update(body).digest('hex'))
  const given = Buffer.from(header.slice('sha256='.length))
  return expected.length === given.length && timingSafeEqual(expected, given)
}

function mentions(text: string, account: string): boolean {
  const escaped = account.replace(/[[\]]/g, match => `\\${match}`)
  return new RegExp(`(^|[^A-Za-z0-9-])@${escaped}(?![A-Za-z0-9-])`, 'i').test(text)
}

function topicFor(source: SourceRecord, issue: Obj | undefined, config: GithubSourceConfig): TopicRef | undefined {
  const number = num(issue, 'number')
  if (number === undefined) return undefined
  const pull = issue?.pull_request !== undefined || str(issue, 'html_url')?.includes('/pull/') === true
  const title = str(issue, 'title')
  const url = str(issue, 'html_url')
  const replyPath: ReplyPath = { sourceId: source.id, address: { repo: config.repo, number } }
  return { externalKey: `${pull ? 'pr' : 'issue'}/${number}`, ...(title ? { title } : {}), ...(url ? { url } : {}), replyPath }
}

function actorOf(user: Obj | undefined): SignalInput['actor'] | undefined {
  const login = str(user, 'login')
  if (!login) return undefined
  return { id: login, name: login, bot: str(user, 'type') === 'Bot' || login.endsWith('[bot]') }
}

function time(value: string | undefined): number {
  const at = value ? Date.parse(value) : NaN
  return Number.isFinite(at) ? at : Date.now()
}

/** A check's summary can run to 65,000 characters; the Work gets the start and the link. */
const CHECK_SUMMARY_CHARS = 2_000

function clip(text: string | undefined, max: number): string | undefined {
  return text && text.length > max ? `${text.slice(0, max)}…` : text
}

/** Check-run outcomes that need someone to look: a red build, not a skipped one. */
const FAILED_CHECKS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure'])

function prTopic(source: SourceRecord, config: GithubSourceConfig, number: number, title?: string): TopicRef {
  return {
    externalKey: `pr/${number}`,
    ...(title ? { title } : {}),
    url: `https://github.com/${config.repo}/pull/${number}`,
    replyPath: { sourceId: source.id, address: { repo: config.repo, number } },
  }
}

/** A failed check run: one Signal from the CI app, on every pull request of this repository it ran for. */
function checkRunSignals(source: SourceRecord, config: GithubSourceConfig, body: Obj | undefined): SignalInput[] {
  const run = obj(body?.check_run)
  const conclusion = str(run, 'conclusion')
  const id = num(run, 'id')
  if (!run || id === undefined || !conclusion || !FAILED_CHECKS.has(conclusion)) return []
  const pulls = Array.isArray(run.pull_requests) ? run.pull_requests.map(obj) : []
  const topics = pulls.flatMap(pull => {
    const number = num(pull, 'number')
    // A run can list pull requests of other repositories (forks); only this one's are its Topics.
    const baseRepo = str(obj(obj(pull?.base)?.repo), 'url')
    if (number === undefined || (baseRepo !== undefined && !baseRepo.toLowerCase().endsWith(`/repos/${config.repo.toLowerCase()}`))) return []
    return [prTopic(source, config, number)]
  })
  // A run for no pull request may be a push to a branch here, or a pull request from a fork (GitHub
  // lists none for those either), and a `check_run` payload does not say which repository its commit
  // is from. So it becomes no branch Topic here: the `check_suite` event, which names it, does that.
  if (topics.length === 0) return []
  const app = obj(run.app)
  const appName = str(app, 'name') ?? 'CI'
  const sha = str(run, 'head_sha')?.slice(0, 7)
  const url = str(run, 'html_url') ?? str(run, 'details_url')
  const text = [`Check "${str(run, 'name') ?? 'check'}" ended ${conclusion.replace(/_/g, ' ')}${sha ? ` on ${sha}` : ''}.`, str(obj(run.output), 'title'), clip(str(obj(run.output), 'summary'), CHECK_SUMMARY_CHARS)]
    .filter(Boolean).join('\n')
  return [{
    externalId: `check-run:${id}:${conclusion}`,
    at: time(str(run, 'completed_at')),
    actor: { id: str(app, 'slug') ?? 'ci', name: appName, bot: true },
    event: 'check',
    body: { text, ...(url ? { url } : {}) },
    topics,
    meta: { event: 'check_run', action: 'completed', conclusion },
  }]
}

/**
 * A failed check suite on a branch of this repository (a push to main, a
 * schedule): one Signal on a Topic of its own, the branch's checks. It has no
 * reply path; a Work it starts reports where it opens a pull request. Only a
 * suite whose head repository GitHub names as this one counts, so a fork's
 * branch called `main` is never this repository's `main`.
 */
function checkSuiteSignals(config: GithubSourceConfig, body: Obj | undefined): SignalInput[] {
  const suite = obj(body?.check_suite)
  const conclusion = str(suite, 'conclusion')
  const id = num(suite, 'id')
  const branch = str(suite, 'head_branch')
  if (!suite || id === undefined || !branch || !conclusion || !FAILED_CHECKS.has(conclusion)) return []
  const headRepo = str(obj(suite.head_repository), 'full_name')
  if (!headRepo || headRepo.toLowerCase() !== config.repo.toLowerCase()) return []
  // A suite for a pull request here reaches that pull request through its check runs.
  if (Array.isArray(suite.pull_requests) && suite.pull_requests.length > 0) return []
  const app = obj(suite.app)
  const sha = str(suite, 'head_sha')?.slice(0, 7)
  return [{
    externalId: `check-suite:${id}:${conclusion}`,
    at: time(str(suite, 'updated_at')),
    actor: { id: str(app, 'slug') ?? 'ci', name: str(app, 'name') ?? 'CI', bot: true },
    event: 'check',
    body: { text: `Checks on ${branch} ended ${conclusion.replace(/_/g, ' ')}${sha ? ` on ${sha}` : ''}.`, url: `https://github.com/${config.repo}/commit/${str(suite, 'head_sha') ?? branch}` },
    topics: [{ externalKey: `check/${branch}`, title: `Checks on ${branch}`, url: `https://github.com/${config.repo}/tree/${branch}` }],
    meta: { event: 'check_suite', action: 'completed', conclusion },
  }]
}

/**
 * The Signals one GitHub event makes, before the Gate. Exported for tests:
 * `issue_comment`, `pull_request_review_comment` (created) and
 * `pull_request_review` (submitted) are messages; `issues` and `pull_request`
 * opened are messages too, and closed or reopened change their Topic's state;
 * `check_run` (on a pull request here) and `check_suite` (on a branch here)
 * completed with a failure are messages from the CI app. The
 * agent account's own messages and every other event give none.
 */
export function signalsFromEvent(source: SourceRecord, event: string, payload: unknown): SignalInput[] {
  const config = githubConfig(source.config)
  const body = obj(payload)
  const repo = str(obj(body?.repository), 'full_name')
  if (!repo || repo.toLowerCase() !== config.repo.toLowerCase()) return []
  const action = str(body, 'action')
  if (event === 'check_run') return action === 'completed' ? checkRunSignals(source, config, body) : []
  if (event === 'check_suite') return action === 'completed' ? checkSuiteSignals(config, body) : []
  let issue: Obj | undefined
  let item: Obj | undefined
  let externalId: string | undefined
  let text: string
  let topicState: TopicState | undefined
  let actorUser: Obj | undefined
  let kind: SignalEvent | undefined = 'comment'
  if (event === 'issue_comment' && action === 'created') {
    issue = obj(body?.issue)
    item = obj(body?.comment)
    externalId = `comment:${String(num(item, 'id'))}`
    text = str(item, 'body') ?? ''
  } else if (event === 'pull_request_review_comment' && action === 'created') {
    issue = pullAsIssue(obj(body?.pull_request))
    item = obj(body?.comment)
    externalId = `review-comment:${String(num(item, 'id'))}`
    text = str(item, 'body') ?? ''
  } else if (event === 'pull_request_review' && action === 'submitted') {
    issue = pullAsIssue(obj(body?.pull_request))
    item = obj(body?.review)
    externalId = `review:${String(num(item, 'id'))}`
    kind = 'review'
    const state = str(item, 'state')?.toLowerCase().replace(/_/g, ' ')
    // An approval with no words is still news to the Work.
    text = str(item, 'body')?.trim() || `Review: ${state ?? 'submitted'}.`
    if (state === 'commented' && !str(item, 'body')?.trim()) return []
    item = item ? { ...item, created_at: str(item, 'submitted_at') } : item
  } else if ((event === 'issues' || event === 'pull_request') && action === 'opened') {
    issue = event === 'issues' ? obj(body?.issue) : pullAsIssue(obj(body?.pull_request))
    item = issue
    externalId = `${event === 'issues' ? 'issue' : 'pull'}:${String(num(issue, 'id'))}:opened`
    kind = 'opened'
    text = [str(issue, 'title'), str(issue, 'body')].filter(Boolean).join('\n\n')
  } else if ((event === 'issues' || event === 'pull_request') && (action === 'closed' || action === 'reopened')) {
    issue = event === 'issues' ? obj(body?.issue) : pullAsIssue(obj(body?.pull_request))
    const merged = event === 'pull_request' && obj(body?.pull_request)?.merged === true
    topicState = action === 'reopened' ? 'open' : merged ? 'merged' : 'closed'
    kind = undefined
    // The one who did it is the event's sender; the item is the issue itself.
    actorUser = obj(body?.sender)
    item = issue ? { ...issue, created_at: str(issue, merged ? 'merged_at' : action === 'closed' ? 'closed_at' : 'updated_at') } : issue
    // Closed, reopened and closed again are three changes: the time keeps them apart.
    externalId = `${event === 'issues' ? 'issue' : 'pull'}:${String(num(issue, 'id'))}:${topicState}:${str(item, 'created_at') ?? ''}`
    text = `${topicState === 'open' ? 'Reopened' : topicState === 'merged' ? 'Merged' : 'Closed'} ${event === 'issues' ? 'issue' : 'pull request'} #${String(num(issue, 'number'))}.`
  } else {
    return []
  }
  const actor = actorOf(actorUser ?? obj(item?.user))
  const topic = topicFor(source, issue, config)
  if (!actor || !topic || !externalId || externalId.includes(':undefined')) return []
  // Its own words never come back in as requests; its own merge or close still changes the Topic.
  if (!topicState && actor.id.toLowerCase() === config.account.toLowerCase()) return []
  const url = str(item, 'html_url')
  const addressed = !topicState && mentions(text, config.account) ? 'mention' as const : undefined
  return [{
    externalId,
    at: time(str(item, 'created_at')),
    actor,
    ...(addressed ? { addressed } : {}),
    ...(kind ? { event: kind } : {}),
    body: { text, ...(url ? { url } : {}) },
    topics: [topic],
    ...(topicState ? { topicState } : {}),
    meta: { event, ...(action ? { action } : {}) },
  }]
}

function pullAsIssue(pull: Obj | undefined): Obj | undefined {
  return pull ? { ...pull, pull_request: {} } : undefined
}

/**
 * A reference a Work's thread gives: a link to an issue or pull request of
 * this repository, `owner/name#12`, or `#12` (read as a pull request, since a
 * Work follows the ones it opens).
 */
export function githubTopicRef(source: SourceRecord, ref: string): TopicRef | undefined {
  const config = githubConfig(source.config)
  const value = ref.trim()
  const link = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i.exec(value)
  const short = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d+)$/.exec(value)
  const repo = link?.[1] ?? short?.[1] ?? config.repo
  const number = Number(link?.[3] ?? short?.[2])
  if ((!link && !short) || !Number.isSafeInteger(number) || number <= 0) return undefined
  if (repo.toLowerCase() !== config.repo.toLowerCase()) return undefined
  if (link?.[2]?.toLowerCase() === 'issues') {
    return { externalKey: `issue/${number}`, url: `https://github.com/${config.repo}/issues/${number}`, replyPath: { sourceId: source.id, address: { repo: config.repo, number } } }
  }
  return prTopic(source, config, number)
}

function githubKind(options: SourceGithubOptions): SourceKind {
  const fetcher = options.fetch ?? fetch
  const apiBase = githubApiBase(options.apiBase)
  return {
    kind: GITHUB_KIND,
    title: 'GitHub',
    webhooks: true,
    validate: githubConfig,
    name: config => githubConfig(config).repo,
    topicRef: githubTopicRef,
    async webhook(source: SourceRecord, request: WebhookRequest): Promise<WebhookResult> {
      if (!source.hookSecret || !validSignature(source.hookSecret, request.body, request.headers['x-hub-signature-256'])) {
        return { kind: 'reject', status: 401, reason: 'bad signature' }
      }
      const event = request.headers['x-github-event'] ?? ''
      let payload: unknown
      try {
        payload = JSON.parse(Buffer.from(request.body).toString('utf8'))
      } catch {
        return { kind: 'reject', status: 400, reason: 'body is not JSON' }
      }
      return { kind: 'signals', signals: signalsFromEvent(source, event, payload) }
    },
    async send(source: SourceRecord, path: ReplyPath, message: OutgoingMessage): Promise<SendResult> {
      const config = githubConfig(source.config)
      // Replies go only to this Source's own repository.
      const repo = config.repo
      const number = path.address.number
      if (typeof number !== 'number') return { status: 'gone', reason: 'reply path has no issue number' }
      const token = await options.token(source)
      const response = await fetcher(`${apiBase}/repos/${repo}/issues/${number}/comments`, {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'x-github-api-version': '2022-11-28',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ body: message.text }),
        // A redirect must not carry the token somewhere else.
        redirect: 'error',
      })
      // A deleted issue, or a locked conversation, can never take the message.
      if (response.status === 410) return { status: 'gone', reason: 'issue deleted' }
      if (response.status === 403 && /locked/i.test(await response.clone().text())) return { status: 'gone', reason: 'conversation locked' }
      if (!response.ok) throw new Error(`GitHub answered ${response.status} to a comment on ${repo}#${number}`)
      const created = obj(await response.json())
      const id = num(created, 'id')
      return { status: 'sent', ...(id !== undefined ? { externalId: String(id) } : {}) }
    },
  }
}

/** Registers the GitHub kind: `await ctx.plugin(sourceGithub, { token })`. */
export const sourceGithub = {
  name: 'desk-source-github',
  inject: ['sources'],
  apply(ctx: Context, options: SourceGithubOptions): void {
    ctx.fiber.effect(() => ctx.get('sources').register(githubKind(options)), 'desk-source-github')
  },
}

export const name = '@tnega/desk-source-github'
