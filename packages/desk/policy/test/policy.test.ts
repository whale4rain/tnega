import { describe, expect, it } from 'vitest'
import type { PolicyBody } from '@tnega/desk'
import { DEFAULT_POLICY, acceptsInferred, gate, normalizePolicy, policyHash } from '../src/index.js'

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
