import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { SourceRecord } from '@tnega/desk'
import { githubApiBase, githubConfig, githubTopicRef, signalsFromEvent, validSignature } from '../src/index.js'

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
      event: 'comment',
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

describe('github follow-up events', () => {
  const repository = { full_name: 'acme/widgets' }
  const pull = (extra: Record<string, unknown> = {}) => ({
    id: 4001, number: 14, title: 'Fix flaky test', html_url: 'https://github.com/acme/widgets/pull/14',
    user: { login: 'tnega-bot', type: 'User' }, merged_at: '2026-11-30T10:00:00Z', closed_at: '2026-11-30T10:00:00Z', ...extra,
  })

  it('turns a merge into a state change of the pull request, even when tnega merged it', () => {
    const [merged] = signalsFromEvent(source, 'pull_request', { action: 'closed', repository, pull_request: pull({ merged: true }), sender: { login: 'alice', type: 'User' } })
    expect(merged).toMatchObject({ topicState: 'merged', actor: { id: 'alice' }, topics: [{ externalKey: 'pr/14' }], body: { text: 'Merged pull request #14.' } })
    expect(merged?.addressed).toBeUndefined()
    const [own] = signalsFromEvent(source, 'pull_request', { action: 'closed', repository, pull_request: pull({ merged: false }), sender: { login: 'tnega-bot', type: 'User' } })
    expect(own).toMatchObject({ topicState: 'closed', actor: { id: 'tnega-bot' } })
    const [reopened] = signalsFromEvent(source, 'issues', { action: 'reopened', repository, issue: { id: 5, number: 12, html_url: 'https://github.com/acme/widgets/issues/12', updated_at: '2026-11-30T11:00:00Z' }, sender: { login: 'bob', type: 'User' } })
    expect(reopened).toMatchObject({ topicState: 'open', topics: [{ externalKey: 'issue/12' }] })
    // A close, a reopen and a second close are three changes, not one.
    const ids = [
      signalsFromEvent(source, 'issues', { action: 'closed', repository, issue: { id: 5, number: 12, closed_at: '2026-11-30T10:00:00Z' }, sender: { login: 'bob' } })[0]?.externalId,
      signalsFromEvent(source, 'issues', { action: 'closed', repository, issue: { id: 5, number: 12, closed_at: '2026-11-30T12:00:00Z' }, sender: { login: 'bob' } })[0]?.externalId,
    ]
    expect(new Set(ids).size).toBe(2)
  })

  it('reads a review with its words, and an approval without any', () => {
    const review = (body: string | null, state: string) => signalsFromEvent(source, 'pull_request_review', {
      action: 'submitted', repository, pull_request: pull(),
      review: { id: 77, body, state, submitted_at: '2026-11-30T09:30:00Z', html_url: 'https://github.com/acme/widgets/pull/14#pullrequestreview-77', user: { login: 'alice', type: 'User' } },
    })
    expect(review('Please rename the helper.', 'changes_requested')[0]).toMatchObject({ externalId: 'review:77', topics: [{ externalKey: 'pr/14' }], body: { text: 'Please rename the helper.' } })
    expect(review(null, 'APPROVED')[0]?.body.text).toBe('Review: approved.')
    // A bare "comment" review carries its words in review comments, which come on their own.
    expect(review('', 'commented')).toEqual([])
  })

  it('turns a failed check run into a Signal from the CI app on its pull requests, and ignores a green one', () => {
    const run = (conclusion: string, pulls: unknown[]) => signalsFromEvent(source, 'check_run', {
      action: 'completed', repository,
      check_run: { id: 900, name: 'test', conclusion, head_sha: 'abcdef123456', html_url: 'https://github.com/acme/widgets/runs/900', completed_at: '2026-11-30T09:40:00Z', app: { slug: 'github-actions', name: 'GitHub Actions' }, output: { title: '2 tests failed' }, pull_requests: pulls },
    })
    const ours = { number: 14, base: { repo: { url: 'https://api.github.com/repos/acme/widgets', name: 'widgets' } } }
    const fork = { number: 3, base: { repo: { url: 'https://api.github.com/repos/someone/widgets', name: 'widgets' } } }
    const [failed] = run('failure', [ours, fork])
    expect(failed).toMatchObject({
      externalId: 'check-run:900:failure', actor: { id: 'github-actions', name: 'GitHub Actions', bot: true },
      topics: [{ externalKey: 'pr/14', replyPath: { address: { repo: 'acme/widgets', number: 14 } } }],
      body: { text: 'Check "test" ended failure on abcdef1.\n2 tests failed', url: 'https://github.com/acme/widgets/runs/900' },
    })
    expect(failed?.topics).toHaveLength(1)
    expect(failed?.event).toBe('check')
    expect(run('success', [ours])).toEqual([])
    // No pull request and no branch: nowhere to put it.
    expect(run('failure', [])).toEqual([])
    // Only a fork's pull request: not this repository's.
    expect(run('failure', [fork])).toEqual([])
  })

  it('puts a failed suite on a branch of this repository on that branch\'s checks, and nothing from a fork', () => {
    // A check run with no pull request does not say whose commit it ran on: no branch Topic from it.
    expect(signalsFromEvent(source, 'check_run', {
      action: 'completed', repository,
      check_run: { id: 901, name: 'build', conclusion: 'failure', head_sha: 'ffff0000', app: { slug: 'github-actions', name: 'GitHub Actions' }, pull_requests: [], check_suite: { head_branch: 'main' } },
    })).toEqual([])
    const suite = (extra: Record<string, unknown>) => signalsFromEvent(source, 'check_suite', {
      action: 'completed', repository,
      check_suite: { id: 77, head_branch: 'main', head_sha: 'ffff000011', conclusion: 'failure', updated_at: '2026-11-30T10:00:00Z', pull_requests: [], app: { slug: 'github-actions', name: 'GitHub Actions' }, head_repository: { full_name: 'acme/widgets' }, ...extra },
    })
    const [signal] = suite({})
    expect(signal).toMatchObject({ event: 'check', externalId: 'check-suite:77:failure', actor: { id: 'github-actions', bot: true }, topics: [{ externalKey: 'check/main', title: 'Checks on main' }] })
    expect(signal?.topics[0]?.replyPath).toBeUndefined()
    expect(suite({ head_repository: { full_name: 'mallory/widgets' } })).toEqual([])
    expect(suite({ head_repository: undefined })).toEqual([])
    expect(suite({ conclusion: 'success' })).toEqual([])
    expect(suite({ pull_requests: [{ number: 14 }] })).toEqual([])
  })

  it('reads what a thread asks to follow, only in its own repository', () => {
    expect(githubTopicRef(source, 'https://github.com/acme/widgets/pull/14')).toMatchObject({ externalKey: 'pr/14', replyPath: { address: { number: 14 } } })
    expect(githubTopicRef(source, '#14')?.externalKey).toBe('pr/14')
    expect(githubTopicRef(source, 'acme/widgets#15')?.externalKey).toBe('pr/15')
    expect(githubTopicRef(source, 'https://github.com/acme/widgets/issues/12')?.externalKey).toBe('issue/12')
    expect(githubTopicRef(source, 'https://github.com/evil/widgets/pull/14')).toBeUndefined()
    expect(githubTopicRef(source, 'other/repo#1')).toBeUndefined()
    expect(githubTopicRef(source, 'pull 14')).toBeUndefined()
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
