import { describe, expect, it } from 'vitest'
import type { Mandate, PolicyBody } from '@tnega/desk'
import { DEFAULT_POLICY, acceptsInferred, gate, mandateHolds, normalizePolicy, policyEffects, policyHash, topicMatches } from '../src/index.js'

const policy = (acceptMode: PolicyBody['acceptMode']): PolicyBody => ({
  acceptMode,
  rules: [],
  sources: { gh: { allowed: ['alice'], bots: ['ci[bot]'] } },
})

const signal = (id: string, bot: boolean, addressed = true) => ({
  sourceId: 'gh',
  actor: { id, bot },
  ...(addressed ? { addressed: 'mention' as const } : {}),
})

describe('gate', () => {
  it.each([
    ['an allowed person who addresses tnega', signal('alice', false), 'observe', { admitted: true, strength: 'explicit', reason: 'allowed_person' }],
    ['an allowed person who does not', signal('alice', false, false), 'act', { admitted: false, reason: 'not_addressed' }],
    ['a person nobody allowed', signal('mallory', false), 'act', { admitted: false, reason: 'not_allowed' }],
    ['a listed bot', signal('ci[bot]', true), 'observe', { admitted: true, strength: 'inferred', reason: 'listed_bot' }],
    ['a listed bot while accepting nothing', signal('ci[bot]', true), 'off', { admitted: false, reason: 'accept_mode_off' }],
    ['another bot', signal('spam[bot]', true), 'act', { admitted: false, reason: 'bot_not_listed' }],
    // A bot named like an allowed person is still a bot.
    ['a bot with an allowed name', signal('alice', true), 'act', { admitted: false, reason: 'bot_not_listed' }],
  ] as const)('%s', (_name, input, mode, expected) => {
    expect(gate(input, policy(mode))).toEqual(expected)
  })

  it('admits nobody under the default policy', () => {
    expect(gate(signal('alice', false), DEFAULT_POLICY)).toEqual({ admitted: false, reason: 'not_allowed' })
  })

  it('accepts inferred work only in act mode', () => {
    expect([acceptsInferred('off'), acceptsInferred('observe'), acceptsInferred('act')]).toEqual([false, false, true])
  })
})

describe('policy bodies', () => {
  it('normalizes a body and hashes it independently of key order', () => {
    const body = normalizePolicy({ sources: { gh: { allowed: [' alice ', 'alice'], bots: [] } }, rules: [{ id: 'r1', text: ' No releases ' }] })
    expect(body).toEqual({ acceptMode: 'observe', rules: [{ id: 'r1', text: 'No releases', enabled: true }], sources: { gh: { allowed: ['alice'], bots: [] } } })
    const reordered: PolicyBody = { sources: body.sources, rules: body.rules, acceptMode: body.acceptMode }
    expect(policyHash(reordered)).toBe(policyHash(body))
    expect(policyHash({ ...body, acceptMode: 'act' })).not.toBe(policyHash(body))
  })

  it.each([
    [{ acceptMode: 'always' }, /acceptMode/],
    [{ rules: [{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }] }, /unique/],
    [{ sources: { gh: { allowed: [''] } } }, /gh.allowed/],
    [[], /policy must be an object/],
  ])('refuses %j', (input, message) => {
    expect(() => normalizePolicy(input)).toThrow(message)
  })
})

describe('admission tables', () => {
  it('matches a topic by key or by family, never by a longer name', () => {
    expect(topicMatches('issue/', 'issue/12')).toBe(true)
    expect(topicMatches('check/main', 'check/main')).toBe(true)
    expect(topicMatches('check/main', 'check/main/nightly')).toBe(true)
    expect(topicMatches('check/main', 'check/main-experimental')).toBe(false)
    expect(topicMatches('issue/1', 'issue/12')).toBe(false)
  })

  const table = (acceptMode: PolicyBody['acceptMode'] = 'observe'): PolicyBody => ({
    acceptMode, rules: [],
    sources: { gh: { allowed: ['alice'], bots: ['github-actions'], admission: [
      { from: 'anyone', event: 'opened', topic: 'issue/' },
      { from: 'bots', event: 'check', topic: 'check/main' },
    ] } },
  })
  const msg = (id: string, bot: boolean, event: 'opened' | 'comment' | 'check', addressed = false) => ({ sourceId: 'gh', actor: { id, bot }, event, ...(addressed ? { addressed: 'mention' as const } : {}) })

  it.each([
    ['a new issue from a stranger', msg('dana', false, 'opened'), 'issue/4', { admitted: true, strength: 'inferred', reason: 'admission_1' }],
    ['a new pull request from a stranger', msg('dana', false, 'opened'), 'pr/4', { admitted: false, reason: 'not_addressed' }],
    ['a stranger\'s comment', msg('dana', false, 'comment'), 'issue/4', { admitted: false, reason: 'not_addressed' }],
    ['a failed check on main from the listed CI bot', msg('github-actions', true, 'check'), 'check/main', { admitted: true, strength: 'inferred', reason: 'admission_2' }],
    ['a failed check on a feature branch', msg('github-actions', true, 'check'), 'check/feature', { admitted: false, reason: 'not_addressed' }],
    ['a failed check on main from an unlisted bot', msg('other-ci', true, 'check'), 'check/main', { admitted: false, reason: 'not_addressed' }],
    // Admission never makes a request explicit, and an allowed person's mention still is.
    ['an allowed person opening an issue with a mention', msg('alice', false, 'opened', true), 'issue/4', { admitted: true, strength: 'explicit', reason: 'allowed_person' }],
  ] as const)('%s', (_name, input, topic, expected) => {
    expect(gate(input, table(), topic)).toEqual(expected)
  })

  it('admits nothing inferred while accepting nothing', () => {
    expect(gate(msg('dana', false, 'opened'), table('off'), 'issue/4')).toEqual({ admitted: false, reason: 'accept_mode_off' })
  })

  it('validates admission rows', () => {
    expect(normalizePolicy({ sources: { gh: { admission: [{ from: 'anyone', event: 'opened', topic: ' issue/ ' }] } } }).sources.gh?.admission).toEqual([{ from: 'anyone', event: 'opened', topic: 'issue/' }])
    expect(() => normalizePolicy({ sources: { gh: { admission: [{ from: 'everyone' }] } } })).toThrow(/from/)
    expect(() => normalizePolicy({ sources: { gh: { admission: [{ from: 'bots', event: 'push' }] } } })).toThrow(/event/)
  })
})

describe('policy changes and Mandates', () => {
  const base: PolicyBody = { acceptMode: 'act', rules: [{ id: 'ci', text: 'Fix red CI on main', enabled: true }], sources: { gh: { allowed: ['alice'], bots: [] } } }
  const explicit: Mandate = { askedBy: { sourceId: 'gh', actor: { id: 'alice', bot: false } }, topicId: 't', strength: 'explicit', scope: 's', rules: [], policyVersion: 1, budget: { tokens: 1, minutes: 1 } }
  const inferred: Mandate = { ...explicit, askedBy: { sourceId: 'gh', actor: { id: 'github-actions', bot: true } }, strength: 'inferred', rules: ['ci'] }

  it('says why a change bears on a Work, and stays quiet when it does not', () => {
    expect(policyEffects(explicit, base, { ...base, rules: [] })).toEqual([])
    expect(policyEffects(explicit, base, { ...base, sources: { gh: { allowed: [], bots: [] } } })).toEqual(['alice, who asked for this Work, may no longer start work on this Source'])
    expect(policyEffects(inferred, base, { ...base, acceptMode: 'observe' })).toEqual(['the Desk no longer acts on inferred requests (accept mode observe)'])
    expect(policyEffects(inferred, base, { ...base, rules: [{ id: 'ci', text: 'Fix red CI on main and release', enabled: true }] })).toEqual(['rule ci, which this Work relies on, now reads: Fix red CI on main and release'])
    expect(policyEffects(inferred, base, { ...base, rules: [{ id: 'ci', text: 'Fix red CI on main', enabled: false }] })).toEqual(['rule ci, which this Work relies on, was turned off'])
    expect(policyEffects(inferred, base, { ...base, rules: [] })).toEqual(['rule ci, which this Work relies on, was removed'])
    // Said once: a later save that still lacks the rule says nothing more, and its return is told.
    expect(policyEffects(inferred, { ...base, rules: [] }, { ...base, rules: [] })).toEqual([])
    expect(policyEffects(inferred, { ...base, rules: [] }, { ...base, rules: [{ id: 'ci', text: 'Fix red CI anywhere', enabled: true }] })).toEqual(['rule ci, which this Work relied on, is back and reads: Fix red CI anywhere'])
    expect(policyEffects(inferred, base, base)).toEqual([])
  })

  it('holds a Mandate only while what granted it still stands', () => {
    expect(mandateHolds(explicit, base)).toBe(true)
    expect(mandateHolds(explicit, { ...base, sources: {} })).toBe(false)
    expect(mandateHolds(inferred, base, base)).toBe(true)
    expect(mandateHolds(inferred, { ...base, acceptMode: 'observe' }, base)).toBe(false)
    expect(mandateHolds(inferred, { ...base, rules: [{ id: 'ci', text: 'changed', enabled: true }] }, base)).toBe(false)
    expect(mandateHolds({ ...explicit, askedBy: { sourceId: 'gh', actor: { id: 'dana', bot: false } }, grantedBy: 'acct' }, base)).toBe(true)
  })
})
