import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from '@tnega/core'
import type { ReplyPath, SignalInput, SourceRecord, TopicRef } from '@tnega/desk'
import type { OutgoingMessage, SendResult, SourceKind, WebhookRequest, WebhookResult } from '@tnega/desk-sources'

/**
 * The GitHub Source kind. One Source instance watches one repository:
 * comments and new issues become Signals on their issue or pull request
 * (the Topic), and replies are issue comments. It talks to GitHub's REST
 * API, so a test points the plugin's `apiBase` option at a mock server.
 *
 * Webhooks first (SA1). Polling the notifications API for servers with no
 * public URL, pull request closes and CI follow in SA2.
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

/**
 * The Signals one GitHub event makes, before the Gate. Exported for tests:
 * `issue_comment` and `pull_request_review_comment` (created) and `issues`
 * (opened) on the configured repository. The agent account's own messages
 * and every other event give none.
 */
export function signalsFromEvent(source: SourceRecord, event: string, payload: unknown): SignalInput[] {
  const config = githubConfig(source.config)
  const body = obj(payload)
  const repo = str(obj(body?.repository), 'full_name')
  if (!repo || repo.toLowerCase() !== config.repo.toLowerCase()) return []
  const action = str(body, 'action')
  let issue: Obj | undefined
  let item: Obj | undefined
  let externalId: string | undefined
  let text: string
  if (event === 'issue_comment' && action === 'created') {
    issue = obj(body?.issue)
    item = obj(body?.comment)
    externalId = `comment:${String(num(item, 'id'))}`
    text = str(item, 'body') ?? ''
  } else if (event === 'pull_request_review_comment' && action === 'created') {
    issue = obj(body?.pull_request)
    if (issue) issue = { ...issue, pull_request: {} }
    item = obj(body?.comment)
    externalId = `review-comment:${String(num(item, 'id'))}`
    text = str(item, 'body') ?? ''
  } else if (event === 'issues' && action === 'opened') {
    issue = obj(body?.issue)
    item = issue
    externalId = `issue:${String(num(issue, 'id'))}:opened`
    text = [str(issue, 'title'), str(issue, 'body')].filter(Boolean).join('\n\n')
  } else {
    return []
  }
  const actor = actorOf(obj(item?.user))
  const topic = topicFor(source, issue, config)
  if (!actor || !topic || !externalId || externalId.endsWith(':undefined')) return []
  // Its own words never come back in as requests.
  if (actor.id.toLowerCase() === config.account.toLowerCase()) return []
  const url = str(item, 'html_url')
  const addressed = mentions(text, config.account) ? 'mention' as const : undefined
  return [{
    externalId,
    at: time(str(item, 'created_at')),
    actor,
    ...(addressed ? { addressed } : {}),
    body: { text, ...(url ? { url } : {}) },
    topics: [topic],
    meta: { event, ...(action ? { action } : {}) },
  }]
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
