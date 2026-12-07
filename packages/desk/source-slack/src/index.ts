import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from '@tnega/core'
import type { ReplyPath, SignalInput, SourceRecord, TopicRef } from '@tnega/desk'
import type { OutgoingMessage, SendResult, SourceKind, WebhookRequest, WebhookResult } from '@tnega/desk-sources'

/**
 * The Slack Source kind. One Source is one Slack app installed in one
 * workspace. Slack's Events API posts to the Source's hook URL, signed with
 * the app's signing secret (the person pastes it when adding the Source);
 * messages become Signals on their thread (the Topic), and replies go back
 * into that thread with `chat.postMessage` and the app's bot token.
 *
 * Webhooks only. Socket Mode (for servers with no public URL) needs a
 * listener that holds a websocket under `ctx.leases`, and comes later.
 */

export type SlackSourceConfig = {
  /** The workspace's id, `T…`: events from any other workspace are not this Source's. */
  teamId: string
  /** The app's bot user, `U…`: `<@U…>` addresses it, and its own messages are dropped. */
  botUserId: string
  /** A name to list the Source under; the team id when left out. */
  label?: string
}

export interface SourceSlackOptions {
  /** The bot token (`xoxb-…`) replies are written with; the composition layer reads it from the secret store. */
  token(source: SourceRecord): Promise<string | undefined>
  /**
   * Where Slack's Web API is: `https://slack.com/api` by default. It is the
   * server's setting, never a Source's. Plain `http` only for a loopback
   * address (a test's mock server).
   */
  apiBase?: string
  fetch?: typeof fetch
  /** The clock signatures are checked against; tests pass their own. */
  now?: () => number
}

export const SLACK_KIND = 'slack'
export const SLACK_API = 'https://slack.com/api'
/** Slack's own advice: refuse a request signed more than five minutes ago, so a captured one cannot be replayed. */
export const SLACK_MAX_SKEW_MS = 5 * 60_000

type Obj = Record<string, unknown>

function obj(value: unknown): Obj | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined
}

function str(o: Obj | undefined, key: string): string | undefined {
  const value = o?.[key]
  return typeof value === 'string' ? value : undefined
}

/** Checks the server's API address: HTTPS, or HTTP on a loopback address for tests. */
export function slackApiBase(value: string | undefined): string {
  const base = (value?.trim() || SLACK_API).replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(base)
  } catch {
    throw new TypeError(`the Slack API address ${base} is not a URL`)
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new TypeError('the Slack API address must use https (http only on a loopback address)')
  }
  return base
}

export function slackConfig(value: unknown): SlackSourceConfig {
  const input = obj(value)
  const teamId = str(input, 'teamId')?.trim()
  if (!teamId || !/^[TE][A-Z0-9]{2,}$/.test(teamId)) throw new TypeError('teamId must be the Slack workspace id (T…)')
  const botUserId = str(input, 'botUserId')?.trim()
  if (!botUserId || !/^[UW][A-Z0-9]{2,}$/.test(botUserId)) throw new TypeError('botUserId must be the app\'s bot user id (U…)')
  const label = str(input, 'label')?.trim()
  if (label !== undefined && label.length > 80) throw new TypeError('label is at most 80 characters')
  // Anything else (an API address, a token) is dropped: the server decides where tokens go.
  return { teamId, botUserId, ...(label ? { label } : {}) }
}

/**
 * Checks `X-Slack-Signature` (`v0=` + HMAC-SHA256 of `v0:<timestamp>:<body>`)
 * and that `X-Slack-Request-Timestamp` is within five minutes of `now`.
 */
export function validSlackSignature(secret: string, body: Uint8Array, headers: Readonly<Record<string, string | undefined>>, now: number): boolean {
  const stamp = headers['x-slack-request-timestamp']
  const header = headers['x-slack-signature']
  if (!stamp || !/^\d{1,12}$/.test(stamp) || !header?.startsWith('v0=')) return false
  if (Math.abs(now - Number(stamp) * 1000) > SLACK_MAX_SKEW_MS) return false
  const mac = createHmac('sha256', secret)
  mac.update(`v0:${stamp}:`)
  mac.update(body)
  const expected = Buffer.from(`v0=${mac.digest('hex')}`)
  const given = Buffer.from(header)
  return expected.length === given.length && timingSafeEqual(expected, given)
}

/** Message subtypes that are someone saying something; edits, joins and deletions are not. */
const SAID = new Set([undefined, 'thread_broadcast', 'file_share', 'bot_message'])

/** A Slack timestamp (`1700000000.123456`) as milliseconds. */
function time(ts: string | undefined): number {
  const at = ts ? Number(ts) * 1000 : NaN
  return Number.isFinite(at) ? Math.round(at) : Date.now()
}

/** The thread's link: Slack resolves `/archives/<channel>/p<ts without the dot>` in any workspace. */
function threadUrl(channel: string, ts: string): string {
  return `https://slack.com/archives/${channel}/p${ts.replace('.', '')}`
}

function threadTopic(source: SourceRecord, channel: string, root: string, direct: boolean): TopicRef {
  const replyPath: ReplyPath = { sourceId: source.id, address: { channel, threadTs: root } }
  return { externalKey: `thread/${channel}/${root}`, title: direct ? 'Direct message' : `Thread in ${channel}`, url: threadUrl(channel, root), replyPath }
}

/**
 * The Signals one Events API payload makes, before the Gate. Exported for
 * tests. A `message` or `app_mention` in a channel the app is in, or a direct
 * message to it, is a Signal on its thread; Slack sends a mention as both, so
 * both carry the message's own id and the second is a no-op. Its own messages,
 * edits, deletions and other workspaces' events give none.
 */
export function slackSignals(source: SourceRecord, payload: unknown): SignalInput[] {
  const config = slackConfig(source.config)
  const body = obj(payload)
  if (str(body, 'type') !== 'event_callback' || str(body, 'team_id') !== config.teamId) return []
  const event = obj(body?.event)
  const type = str(event, 'type')
  if (type !== 'message' && type !== 'app_mention') return []
  const subtype = str(event, 'subtype')
  if (!SAID.has(subtype)) return []
  const channel = str(event, 'channel')
  const ts = str(event, 'ts')
  if (!channel || !ts) return []
  const user = str(event, 'user')
  const botId = str(event, 'bot_id')
  // Its own words never come back in as requests.
  if (user === config.botUserId) return []
  const id = user ?? botId
  if (!id) return []
  const direct = str(event, 'channel_type') === 'im'
  const text = str(event, 'text') ?? ''
  const mentioned = type === 'app_mention' || text.includes(`<@${config.botUserId}>`)
  const root = str(event, 'thread_ts') ?? ts
  const profile = obj(event?.user_profile)
  const name = str(profile, 'display_name') || str(profile, 'real_name') || str(event, 'username')
  return [{
    externalId: `message:${channel}:${ts}`,
    at: time(ts),
    actor: { id, ...(name ? { name } : {}), bot: botId !== undefined || subtype === 'bot_message' },
    ...(direct ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {}),
    event: 'comment',
    body: { text, url: threadUrl(channel, ts) },
    topics: [threadTopic(source, channel, root, direct)],
    meta: { event: type, ...(subtype ? { subtype } : {}), channel, ...(direct ? { direct: true } : {}) },
  }]
}

/**
 * A reference a Work's thread gives to a Slack thread: a message link
 * (`https://<workspace>.slack.com/archives/C…/p…`, or `slack.com` with no
 * workspace as the Signals' own links are, with `thread_ts` when it is a reply). Another platform's reference is not this Source's.
 */
export function slackTopicRef(source: SourceRecord, ref: string): TopicRef | undefined {
  const link = /^https:\/\/(?:[a-z0-9-]+\.)?slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?(.*))?$/i.exec(ref.trim())
  if (!link?.[1] || !link[2] || !link[3]) return undefined
  const channel = link[1].toUpperCase()
  const threadTs = new URLSearchParams(link[4] ?? '').get('thread_ts')
  const root = threadTs && /^\d{10}\.\d{6}$/.test(threadTs) ? threadTs : `${link[2]}.${link[3]}`
  return threadTopic(source, channel, root, channel.startsWith('D'))
}

/** Slack answers 200 with `ok: false` for most failures; these mean the conversation can never take a message. */
const GONE = new Set(['channel_not_found', 'is_archived', 'not_in_channel', 'thread_not_found', 'message_not_found', 'cannot_reply_to_message', 'account_inactive'])

function slackKind(options: SourceSlackOptions): SourceKind {
  const fetcher = options.fetch ?? fetch
  const apiBase = slackApiBase(options.apiBase)
  const now = options.now ?? Date.now
  return {
    kind: SLACK_KIND,
    title: 'Slack',
    webhooks: true,
    hookSecret: 'given',
    validate: slackConfig,
    name: value => {
      const config = slackConfig(value)
      return config.label ?? config.teamId
    },
    topicRef: slackTopicRef,
    async webhook(source: SourceRecord, request: WebhookRequest): Promise<WebhookResult> {
      if (!source.hookSecret || !validSlackSignature(source.hookSecret, request.body, request.headers, now())) {
        return { kind: 'reject', status: 401, reason: 'bad signature' }
      }
      let payload: unknown
      try {
        payload = JSON.parse(Buffer.from(request.body).toString('utf8'))
      } catch {
        return { kind: 'reject', status: 400, reason: 'body is not JSON' }
      }
      const body = obj(payload)
      // Slack checks the URL once, signed like any event, when the app's Event Subscriptions are saved.
      if (str(body, 'type') === 'url_verification') {
        const challenge = str(body, 'challenge')
        return challenge ? { kind: 'answer', status: 200, contentType: 'text/plain', body: challenge } : { kind: 'reject', status: 400, reason: 'no challenge' }
      }
      return { kind: 'signals', signals: slackSignals(source, payload) }
    },
    async send(source: SourceRecord, path: ReplyPath, message: OutgoingMessage): Promise<SendResult> {
      const channel = path.address.channel
      const threadTs = path.address.threadTs
      if (typeof channel !== 'string' || typeof threadTs !== 'string') return { status: 'gone', reason: 'reply path has no Slack thread' }
      const token = await options.token(source)
      if (!token) throw new Error('no Slack bot token is saved for this Desk (SLACK_BOT_TOKEN)')
      const response = await fetcher(`${apiBase}/chat.postMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
        body: JSON.stringify({ channel, thread_ts: threadTs, text: message.text, unfurl_links: false }),
        // A redirect must not carry the token somewhere else.
        redirect: 'error',
      })
      if (!response.ok) throw new Error(`Slack answered ${response.status} to a message in ${channel}`)
      const answer = obj(await response.json())
      if (answer?.ok !== true) {
        const error = str(answer, 'error') ?? 'unknown error'
        if (GONE.has(error)) return { status: 'gone', reason: error }
        throw new Error(`Slack refused a message in ${channel}: ${error}`)
      }
      const ts = str(answer, 'ts')
      return { status: 'sent', ...(ts ? { externalId: ts } : {}) }
    },
  }
}

/** Registers the Slack kind: `await ctx.plugin(sourceSlack, { token })`. */
export const sourceSlack = {
  name: 'desk-source-slack',
  inject: ['sources'],
  apply(ctx: Context, options: SourceSlackOptions): void {
    ctx.fiber.effect(() => ctx.get('sources').register(slackKind(options)), 'desk-source-slack')
  },
}

export const name = '@tnega/desk-source-slack'
