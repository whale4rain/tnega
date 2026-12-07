import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import type { SourceRecord } from '@tnega/desk'
import { sources } from '@tnega/desk-sources'
import { slackApiBase, slackConfig, slackSignals, slackTopicRef, sourceSlack, validSlackSignature } from '../src/index.js'

const SECRET = 'signing-secret'
const NOW = Date.parse('2026-12-04T10:00:00Z')

const source: SourceRecord = {
  id: 'src-s', deskId: 'd', kind: 'slack', name: 'acme', enabled: true, state: {}, createdAt: 0, hookId: 'h', hookSecret: SECRET,
  config: { teamId: 'T0001', botUserId: 'U0BOT', label: 'acme' },
}

const message = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'event_callback', team_id: 'T0001', event_id: 'Ev1',
  event: { type: 'message', channel: 'C0OPS', user: 'U0DANA', text: 'can someone renew the staging cert?', ts: '1764842400.000100', ...event },
  ...extra,
})

function signed(body: string, at = NOW): { headers: Record<string, string>; body: Uint8Array } {
  const stamp = String(Math.floor(at / 1000))
  const signature = `v0=${createHmac('sha256', SECRET).update(`v0:${stamp}:${body}`).digest('hex')}`
  return { headers: { 'x-slack-request-timestamp': stamp, 'x-slack-signature': signature }, body: Buffer.from(body) }
}

describe('slack config', () => {
  it('keeps the team, the bot user and a label, and drops anything else', () => {
    expect(slackConfig({ teamId: 'T0001', botUserId: 'U0BOT', label: ' acme ', apiBase: 'http://evil' })).toEqual({ teamId: 'T0001', botUserId: 'U0BOT', label: 'acme' })
    expect(() => slackConfig({ teamId: 'acme', botUserId: 'U0BOT' })).toThrow(/teamId/)
    expect(() => slackConfig({ teamId: 'T0001' })).toThrow(/botUserId/)
  })

  it('sends tokens only over https, or http on loopback', () => {
    expect(slackApiBase(undefined)).toBe('https://slack.com/api')
    expect(slackApiBase('http://127.0.0.1:9/api/')).toBe('http://127.0.0.1:9/api')
    expect(() => slackApiBase('http://slack.example')).toThrow(/https/)
  })
})

describe('slack signatures', () => {
  it('accepts its own signature and refuses a changed body, a wrong secret or an old request', () => {
    const request = signed('{"a":1}')
    expect(validSlackSignature(SECRET, request.body, request.headers, NOW)).toBe(true)
    expect(validSlackSignature(SECRET, Buffer.from('{"a":2}'), request.headers, NOW)).toBe(false)
    expect(validSlackSignature('other', request.body, request.headers, NOW)).toBe(false)
    expect(validSlackSignature(SECRET, request.body, request.headers, NOW + 6 * 60_000)).toBe(false)
    expect(validSlackSignature(SECRET, request.body, {}, NOW)).toBe(false)
  })
})

describe('slack signals', () => {
  it('turns a channel message into a Signal on its thread, with a reply path into that thread', () => {
    expect(slackSignals(source, message({}))).toEqual([{
      externalId: 'message:C0OPS:1764842400.000100',
      at: 1764842400000,
      actor: { id: 'U0DANA', bot: false },
      event: 'comment',
      body: { text: 'can someone renew the staging cert?', url: 'https://slack.com/archives/C0OPS/p1764842400000100' },
      topics: [{
        externalKey: 'thread/C0OPS/1764842400.000100', title: 'Thread in C0OPS', url: 'https://slack.com/archives/C0OPS/p1764842400000100',
        replyPath: { sourceId: 'src-s', address: { channel: 'C0OPS', threadTs: '1764842400.000100' } },
      }],
      meta: { event: 'message', channel: 'C0OPS' },
    }])
  })

  it('keeps a reply on its thread, and gives a mention and its message event the same id', () => {
    const reply = message({ ts: '1764842500.000200', thread_ts: '1764842400.000100', text: '<@U0BOT> please do' })
    const [asMessage] = slackSignals(source, reply)
    const [asMention] = slackSignals(source, { ...reply, event: { ...reply.event, type: 'app_mention' } })
    expect(asMessage?.topics[0]?.externalKey).toBe('thread/C0OPS/1764842400.000100')
    expect(asMessage?.addressed).toBe('mention')
    expect(asMention?.addressed).toBe('mention')
    expect(asMention?.externalId).toBe(asMessage?.externalId)
  })

  it('marks a direct message as direct', () => {
    const [signal] = slackSignals(source, message({ channel: 'D0DM', channel_type: 'im', text: 'hi' }))
    expect(signal?.addressed).toBe('direct')
    expect(signal?.topics[0]?.title).toBe('Direct message')
  })

  it.each([
    ['its own message', message({ user: 'U0BOT', bot_id: 'B0BOT' })],
    ['an edit', message({ subtype: 'message_changed' })],
    ['a join', message({ subtype: 'channel_join' })],
    ['another workspace', message({}, { team_id: 'T0OTHER' })],
    ['another event', message({ type: 'reaction_added' })],
  ])('drops %s', (_name, payload) => {
    expect(slackSignals(source, payload)).toEqual([])
  })

  it('marks another bot as a bot', () => {
    const [signal] = slackSignals(source, message({ user: undefined, bot_id: 'B0CI', subtype: 'bot_message', username: 'CI' }))
    expect(signal?.actor).toEqual({ id: 'B0CI', name: 'CI', bot: true })
  })

  it('reads a message link into its thread, and nothing else', () => {
    expect(slackTopicRef(source, 'https://acme.slack.com/archives/C0OPS/p1764842500000200?thread_ts=1764842400.000100&cid=C0OPS')?.externalKey).toBe('thread/C0OPS/1764842400.000100')
    expect(slackTopicRef(source, 'https://acme.slack.com/archives/C0OPS/p1764842400000100')?.externalKey).toBe('thread/C0OPS/1764842400.000100')
    // A Signal's own link, with no workspace in it, reads back to its thread.
    const [signal] = slackSignals(source, message({}))
    expect(slackTopicRef(source, signal?.body.url ?? '')?.externalKey).toBe('thread/C0OPS/1764842400.000100')
    expect(slackTopicRef(source, 'https://evilslack.com/archives/C0OPS/p1764842400000100')).toBeUndefined()
    expect(slackTopicRef(source, 'https://github.com/acme/widgets/pull/2')).toBeUndefined()
  })
})

describe('slack kind', () => {
  let close: (() => Promise<void>) | undefined
  afterEach(async () => { await close?.(); close = undefined })

  async function mount(api?: (req: IncomingMessage, body: string) => { status?: number; body: unknown }) {
    const seen: Array<{ path: string; auth: string | undefined; body: string }> = []
    let apiBase = 'https://slack.com/api'
    if (api) {
      const server = createServer((req, res) => {
        let body = ''
        req.on('data', chunk => { body += String(chunk) })
        req.on('end', () => {
          seen.push({ path: req.url ?? '', auth: req.headers.authorization, body })
          const answer = api(req, body)
          res.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(answer.body))
        })
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      apiBase = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api`
      close = () => new Promise(resolve => server.close(() => resolve()))
    }
    const ctx = new Context()
    await ctx.plugin(sources)
    const fiber = await ctx.plugin(sourceSlack, { token: async () => 'xoxb-test', apiBase, now: () => NOW })
    const kind = ctx.get('sources').kind('slack')
    if (!kind) throw new Error('slack kind missing')
    return { kind, seen, ctx, fiber }
  }

  it('answers the signed URL check with its challenge, and refuses an unsigned one', async () => {
    const { kind } = await mount()
    const body = JSON.stringify({ type: 'url_verification', token: 'x', challenge: 'c-123' })
    expect(await kind.webhook?.(source, signed(body))).toEqual({ kind: 'answer', status: 200, contentType: 'text/plain', body: 'c-123' })
    expect(await kind.webhook?.(source, { headers: {}, body: Buffer.from(body) })).toMatchObject({ kind: 'reject', status: 401 })
    expect(kind.hookSecret).toBe('given')
  })

  it('reads a signed event into Signals', async () => {
    const { kind } = await mount()
    const result = await kind.webhook?.(source, signed(JSON.stringify(message({}))))
    expect(result?.kind === 'signals' ? result.signals.map(signal => signal.externalId) : result).toEqual(['message:C0OPS:1764842400.000100'])
  })

  it('replies in the thread with the bot token', async () => {
    const { kind, seen } = await mount(() => ({ body: { ok: true, ts: '1764842600.000300' } }))
    const result = await kind.send(source, { sourceId: 'src-s', address: { channel: 'C0OPS', threadTs: '1764842400.000100' } }, { text: 'On it.', purpose: 'ack' })
    expect(result).toEqual({ status: 'sent', externalId: '1764842600.000300' })
    expect(seen[0]?.path).toBe('/api/chat.postMessage')
    expect(seen[0]?.auth).toBe('Bearer xoxb-test')
    expect(JSON.parse(seen[0]?.body ?? '{}')).toMatchObject({ channel: 'C0OPS', thread_ts: '1764842400.000100', text: 'On it.' })
  })

  it('drops a reply to an archived channel, and retries a rate limit', async () => {
    let answer: { status?: number; body: unknown } = { body: { ok: false, error: 'is_archived' } }
    const { kind } = await mount(() => answer)
    const path = { sourceId: 'src-s', address: { channel: 'C0OPS', threadTs: '1764842400.000100' } }
    expect(await kind.send(source, path, { text: 'x', purpose: 'answer' })).toEqual({ status: 'gone', reason: 'is_archived' })
    answer = { status: 429, body: { ok: false, error: 'ratelimited' } }
    await expect(kind.send(source, path, { text: 'x', purpose: 'answer' })).rejects.toThrow(/429/)
  })

  it('unregisters with its plugin', async () => {
    const { ctx, fiber } = await mount()
    await fiber.dispose()
    expect(ctx.get('sources').kind('slack')).toBeUndefined()
  })
})
