import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import type { SourceRecord } from '@tnega/desk'
import { sources } from '@tnega/desk-sources'
import { feishuApiBase, feishuConfig, feishuDecrypt, feishuSignals, sourceFeishu, validFeishuSignature } from '../src/index.js'

const KEY = 'encrypt-key'
const TOKEN = 'verification-token'
const NOW = Date.parse('2026-12-04T10:00:00Z')

const source: SourceRecord = {
  id: 'src-f', deskId: 'd', kind: 'feishu', name: 'acme', enabled: true, state: {}, createdAt: 0, hookId: 'h', hookSecret: KEY,
  config: { appId: 'cli_a1', botOpenId: 'ou_bot', verificationToken: TOKEN, label: 'acme' },
}

function encrypt(plain: string): string {
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(KEY).digest(), iv)
  return Buffer.concat([iv, cipher.update(plain, 'utf8'), cipher.final()]).toString('base64')
}

/** A request as Feishu sends it: the event encrypted, the body signed. */
function request(payload: unknown, options: { sign?: boolean; at?: number } = {}): { headers: Record<string, string>; body: Uint8Array } {
  const body = JSON.stringify({ encrypt: encrypt(JSON.stringify(payload)) })
  if (options.sign === false) return { headers: {}, body: Buffer.from(body) }
  const stamp = String(Math.floor((options.at ?? NOW) / 1000))
  const nonce = 'n-1'
  const signature = createHash('sha256').update(stamp + nonce + KEY + body).digest('hex')
  return { headers: { 'x-lark-request-timestamp': stamp, 'x-lark-request-nonce': nonce, 'x-lark-signature': signature }, body: Buffer.from(body) }
}

const message = (message: Record<string, unknown>, header: Record<string, unknown> = {}) => ({
  schema: '2.0',
  header: { event_id: 'e1', event_type: 'im.message.receive_v1', token: TOKEN, app_id: 'cli_a1', create_time: '1764842400000', ...header },
  event: {
    sender: { sender_id: { open_id: 'ou_dana' }, sender_type: 'user' },
    message: {
      message_id: 'om_1', chat_id: 'oc_ops', chat_type: 'group', message_type: 'text', create_time: '1764842400000',
      content: JSON.stringify({ text: '@_user_1 can someone renew the staging cert?' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'tnega' }],
      ...message,
    },
  },
})

describe('feishu config and crypto', () => {
  it('needs the app, the bot and the Verification Token', () => {
    expect(feishuConfig({ appId: 'cli_a1', botOpenId: 'ou_bot', verificationToken: TOKEN, apiBase: 'http://evil' })).toEqual({ appId: 'cli_a1', botOpenId: 'ou_bot', verificationToken: TOKEN })
    expect(() => feishuConfig({ appId: 'a1', botOpenId: 'ou_bot', verificationToken: TOKEN })).toThrow(/appId/)
    expect(() => feishuConfig({ appId: 'cli_a1', botOpenId: 'ou_bot' })).toThrow(/verificationToken/)
  })

  it('sends secrets only over https, or http on loopback', () => {
    expect(feishuApiBase(undefined)).toBe('https://open.feishu.cn/open-apis')
    expect(() => feishuApiBase('http://open.feishu.example')).toThrow(/https/)
  })

  it('opens what Feishu encrypts, and nothing with another key', () => {
    const sealed = encrypt('{"a":1}')
    expect(feishuDecrypt(KEY, sealed)).toBe('{"a":1}')
    expect(feishuDecrypt('other', sealed)).not.toBe('{"a":1}')
    expect(feishuDecrypt(KEY, 'short')).toBeUndefined()
  })

  it('checks the signature and its age', () => {
    const signed = request({ a: 1 })
    expect(validFeishuSignature(KEY, signed.body, signed.headers, NOW)).toBe(true)
    expect(validFeishuSignature(KEY, Buffer.from('{}'), signed.headers, NOW)).toBe(false)
    expect(validFeishuSignature(KEY, signed.body, signed.headers, NOW + 6 * 60_000)).toBe(false)
  })
})

describe('feishu signals', () => {
  it('turns a group mention into an addressed Signal on its thread', () => {
    expect(feishuSignals(source, message({}))).toEqual([{
      externalId: 'message:om_1',
      at: 1764842400000,
      actor: { id: 'ou_dana', bot: false },
      addressed: 'mention',
      event: 'comment',
      body: { text: '@tnega can someone renew the staging cert?' },
      topics: [{ externalKey: 'thread/oc_ops/om_1', title: 'Group thread', replyPath: { sourceId: 'src-f', address: { messageId: 'om_1' } } }],
      meta: { event: 'im.message.receive_v1', chat: 'oc_ops' },
    }])
  })

  it('keeps a reply on its root, and marks a direct chat as direct', () => {
    const [reply] = feishuSignals(source, message({ message_id: 'om_2', root_id: 'om_1', mentions: [] }))
    expect(reply?.topics[0]?.externalKey).toBe('thread/oc_ops/om_1')
    expect(reply?.addressed).toBeUndefined()
    const [direct] = feishuSignals(source, message({ chat_type: 'p2p', mentions: [] }))
    expect(direct?.addressed).toBe('direct')
  })

  it('reads the text of a rich post', () => {
    const content = JSON.stringify({ title: 'Cert', content: [[{ tag: 'text', text: 'renew ' }, { tag: 'at', user_name: 'tnega' }]] })
    const [signal] = feishuSignals(source, message({ message_type: 'post', content, mentions: [] }))
    expect(signal?.body.text).toBe('Cert\nrenew @tnega')
  })

  it.each([
    ['a wrong Verification Token', message({}, { token: 'nope' })],
    ['another app', message({}, { app_id: 'cli_other' })],
    ['another event', message({}, { event_type: 'im.chat.member.bot.added_v1' })],
    ['its own message', { ...message({}), event: { ...message({}).event, sender: { sender_id: { open_id: 'ou_bot' }, sender_type: 'app' } } }],
  ])('drops %s', (_name, payload) => {
    expect(feishuSignals(source, payload)).toEqual([])
  })
})

describe('feishu kind', () => {
  let close: (() => Promise<void>) | undefined
  afterEach(async () => { await close?.(); close = undefined })

  async function mount(api?: (path: string, body: string, auth: string | undefined) => unknown) {
    let apiBase = 'https://open.feishu.cn/open-apis'
    if (api) {
      const server = createServer((req, res) => {
        let body = ''
        req.on('data', chunk => { body += String(chunk) })
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(api(req.url ?? '', body, req.headers.authorization)))
        })
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      apiBase = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/open-apis`
      close = () => new Promise(resolve => server.close(() => resolve()))
    }
    const ctx = new Context()
    await ctx.plugin(sources)
    await ctx.plugin(sourceFeishu, { appSecret: async () => 'app-secret', apiBase, now: () => NOW })
    const kind = ctx.get('sources').kind('feishu')
    if (!kind) throw new Error('feishu kind missing')
    return kind
  }

  it('answers the URL check only with the Verification Token, which the API never shows', async () => {
    const kind = await mount()
    expect(kind.privateConfig).toEqual(['verificationToken'])
    expect(await kind.webhook?.(source, request({ type: 'url_verification', token: TOKEN, challenge: 'c-1' }, { sign: false })))
      .toEqual({ kind: 'answer', status: 200, contentType: 'application/json', body: '{"challenge":"c-1"}' })
    expect(await kind.webhook?.(source, request({ type: 'url_verification', token: 'nope', challenge: 'c-1' }, { sign: false }))).toMatchObject({ kind: 'reject', status: 401 })
  })

  it('takes only signed, encrypted events', async () => {
    const kind = await mount()
    const result = await kind.webhook?.(source, request(message({})))
    expect(result?.kind === 'signals' ? result.signals.map(signal => signal.externalId) : result).toEqual(['message:om_1'])
    expect(await kind.webhook?.(source, request(message({}), { sign: false }))).toMatchObject({ kind: 'reject', status: 401 })
    expect(await kind.webhook?.(source, { headers: {}, body: Buffer.from(JSON.stringify(message({}))) })).toMatchObject({ kind: 'reject', status: 400 })
  })

  it('replies in the thread with a tenant token it fetches once', async () => {
    const seen: Array<{ path: string; body: string; auth: string | undefined }> = []
    const kind = await mount((path, body, auth) => {
      seen.push({ path, body, auth })
      if (path.endsWith('/tenant_access_token/internal')) return { code: 0, tenant_access_token: 't-1', expire: 7200 }
      return { code: 0, data: { message_id: 'om_9' } }
    })
    const path = { sourceId: 'src-f', address: { messageId: 'om_1' } }
    expect(await kind.send(source, path, { text: 'On it.', purpose: 'ack' })).toEqual({ status: 'sent', externalId: 'om_9' })
    await kind.send(source, path, { text: 'Done.', purpose: 'result' })
    expect(seen.map(entry => entry.path)).toEqual(['/open-apis/auth/v3/tenant_access_token/internal', '/open-apis/im/v1/messages/om_1/reply', '/open-apis/im/v1/messages/om_1/reply'])
    expect(JSON.parse(seen[0]?.body ?? '{}')).toEqual({ app_id: 'cli_a1', app_secret: 'app-secret' })
    expect(seen[1]?.auth).toBe('Bearer t-1')
    expect(JSON.parse(seen[1]?.body ?? '{}')).toEqual({ msg_type: 'text', content: '{"text":"On it."}', reply_in_thread: true })
  })

  it('drops a reply to a withdrawn message', async () => {
    const kind = await mount(path => path.endsWith('/internal') ? { code: 0, tenant_access_token: 't', expire: 7200 } : { code: 230011, msg: 'message withdrawn' })
    expect(await kind.send(source, { sourceId: 'src-f', address: { messageId: 'om_1' } }, { text: 'x', purpose: 'answer' })).toEqual({ status: 'gone', reason: 'message withdrawn' })
  })
})
