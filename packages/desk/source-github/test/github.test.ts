import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { SourceRecord } from '@tnega/desk'
import { githubApiBase, githubConfig, signalsFromEvent, validSignature } from '../src/index.js'

const source: SourceRecord = {
  id: 'src-1', deskId: 'd', kind: 'github', name: 'acme/widgets', enabled: true, state: {}, createdAt: 0,
  config: { repo: 'acme/widgets', account: 'tnega-bot' },
}

const comment = (body: string, login = 'alice', extra: Record<string, unknown> = {}) => ({
  action: 'created',
  repository: { full_name: 'acme/widgets' },
  issue: { number: 12, title: 'Flaky test', html_url: 'https://github.com/acme/widgets/issues/12', ...extra },
  comment: { id: 555, body, html_url: 'https://github.com/acme/widgets/issues/12#issuecomment-555', created_at: '2026-11-30T09:00:00Z', user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' } },
})

describe('github signals', () => {
  it('turns a mention in an issue comment into an addressed Signal on its issue', () => {
    expect(signalsFromEvent(source, 'issue_comment', comment('Hey @tnega-bot, can you look?'))).toEqual([{
      externalId: 'comment:555',
      at: Date.parse('2026-11-30T09:00:00Z'),
      actor: { id: 'alice', name: 'alice', bot: false },
      addressed: 'mention',
      body: { text: 'Hey @tnega-bot, can you look?', url: 'https://github.com/acme/widgets/issues/12#issuecomment-555' },
      topics: [{ externalKey: 'issue/12', title: 'Flaky test', url: 'https://github.com/acme/widgets/issues/12', replyPath: { sourceId: 'src-1', address: { repo: 'acme/widgets', number: 12 } } }],
      meta: { event: 'issue_comment', action: 'created' },
    }])
  })

  it('keys a pull request conversation apart from an issue', () => {
    const [signal] = signalsFromEvent(source, 'issue_comment', comment('@tnega-bot rebase', 'alice', { pull_request: {} }))
    expect(signal?.topics[0]?.externalKey).toBe('pr/12')
  })

  it.each([
    ['a comment without a mention is not addressed', comment('looks good'), 1, undefined],
    ['a longer name is not a mention', comment('@tnega-botany'), 1, undefined],
    ['its own comment is dropped', comment('@tnega-bot done', 'tnega-bot'), 0, undefined],
    ['a bot is marked a bot', comment('@tnega-bot nightly failed', 'ci[bot]'), 1, undefined],
  ])('%s', (_name, payload, count) => {
    const signals = signalsFromEvent(source, 'issue_comment', payload)
    expect(signals).toHaveLength(count)
    if (payload.comment.body === 'looks good' || payload.comment.body === '@tnega-botany') expect(signals[0]?.addressed).toBeUndefined()
    if (payload.comment.user.login === 'ci[bot]') expect(signals[0]?.actor.bot).toBe(true)
  })

  it('ignores other repositories, edits and unknown events', () => {
    expect(signalsFromEvent(source, 'issue_comment', { ...comment('@tnega-bot'), repository: { full_name: 'evil/fork' } })).toEqual([])
    expect(signalsFromEvent(source, 'issue_comment', { ...comment('@tnega-bot'), action: 'edited' })).toEqual([])
    expect(signalsFromEvent(source, 'issue_comment', { ...comment('@tnega-bot'), repository: undefined })).toEqual([])
    expect(signalsFromEvent(source, 'push', {})).toEqual([])
  })

  it('reads an opened issue with its title and body', () => {
    const [signal] = signalsFromEvent(source, 'issues', {
      action: 'opened', repository: { full_name: 'acme/widgets' },
      issue: { id: 99, number: 13, title: 'Crash', body: '@tnega-bot it crashes', html_url: 'https://github.com/acme/widgets/issues/13', user: { login: 'alice', type: 'User' } },
    })
    expect(signal).toMatchObject({ externalId: 'issue:99:opened', addressed: 'mention', body: { text: 'Crash\n\n@tnega-bot it crashes' } })
  })
})

describe('github config and signatures', () => {
  it('normalizes a configuration and refuses a bad one', () => {
    // A Source cannot say where the token is sent: `apiBase` is not part of its configuration.
    expect(githubConfig({ repo: 'acme/widgets', account: '@tnega-bot', apiBase: 'http://evil.example' })).toEqual({ repo: 'acme/widgets', account: 'tnega-bot' })
    expect(() => githubConfig({ repo: 'widgets', account: 'x' })).toThrow(/owner\/name/)
  })

  it('sends tokens only over https, or http on a loopback address', () => {
    expect(githubApiBase(undefined)).toBe('https://api.github.com')
    expect(githubApiBase('http://127.0.0.1:9/')).toBe('http://127.0.0.1:9')
    expect(() => githubApiBase('http://169.254.169.254')).toThrow(/https/)
    expect(() => githubApiBase('http://evil.example')).toThrow(/https/)
    expect(() => githubApiBase('file:///etc')).toThrow(/https/)
  })

  it('checks the signature over the raw body', () => {
    const body = Buffer.from('{"a":1}')
    const header = `sha256=${createHmac('sha256', 'secret').update(body).digest('hex')}`
    expect(validSignature('secret', body, header)).toBe(true)
    expect(validSignature('other', body, header)).toBe(false)
    expect(validSignature('secret', Buffer.from('{"a":2}'), header)).toBe(false)
    expect(validSignature('secret', body, undefined)).toBe(false)
    expect(validSignature('secret', body, 'sha1=abc')).toBe(false)
  })
})
