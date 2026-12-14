import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AttentionError, type DecisionEvent } from '@tnega/attention'
import { USER_ADDRESS, agentAddress } from '@tnega/box'
import { Context } from '@tnega/core'
import { blackboardLocal } from '../../blackboard-local/src/index.js'
import { boxBlackboard } from '../../box-blackboard/src/index.js'
import { attentionBlackboard } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 50,
  })))
})

const coordinator = '11111111-1111-4111-8111-111111111111'

async function mount(): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), 'tnega-attention-'))
  directories.push(root)
  const ctx = new Context()
  await ctx.plugin(blackboardLocal, { root })
  await ctx.plugin(boxBlackboard, { projectId: '22222222-2222-4222-8222-222222222222' })
  await ctx.plugin(attentionBlackboard)
  return ctx
}

const ask = {
  askedBy: coordinator,
  question: 'Merge the release PR now?',
  options: [
    { label: 'Merge now', consequence: 'The PR merges and the tag can be pushed.' },
    { label: 'Wait', consequence: 'Nothing changes until you say so.' },
  ],
  recommended: 0,
}

it('keeps an open decision until the user answers, then tells the asker as the user', async () => {
  const ctx = await mount()
  try {
    const events: string[] = []
    ctx.on('attention/asked', (event: DecisionEvent) => { events.push(`asked ${event.decision.state}`) })
    ctx.on('attention/answered', (event: DecisionEvent) => { events.push(`answered ${event.decision.state}`) })
    const decision = await ctx.attention.ask(ask)
    expect(await ctx.attention.list({ open: true })).toEqual([decision])

    const answered = await ctx.attention.answer(decision.id, 1)
    expect(answered).toMatchObject({ state: 'answered', choice: 1 })
    expect(await ctx.attention.list({ open: true })).toEqual([])
    const [message] = await ctx.box.inbox(agentAddress(coordinator))
    expect(message).toMatchObject({ sender: USER_ADDRESS, kind: 'user-message', placement: { kind: 'main' } })
    expect(message?.text).toBe('Chose "Wait" on "Merge the release PR now?"')
    expect(events).toEqual(['asked open', 'answered answered'])

    // Closed stays closed: a second tap is refused and sends nothing.
    await expect(ctx.attention.answer(decision.id, 0)).rejects.toMatchObject({ code: 'ATTENTION_CLOSED' })
    expect(await ctx.box.inbox(agentAddress(coordinator))).toHaveLength(1)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('lets only the asker withdraw a card, and a withdrawn card sends nothing', async () => {
  const ctx = await mount()
  try {
    const decision = await ctx.attention.ask(ask)
    await expect(ctx.attention.withdraw(decision.id, 'someone-else')).rejects.toBeInstanceOf(AttentionError)
    const closed = await ctx.attention.withdraw(decision.id, coordinator, 0)
    expect(closed).toMatchObject({ state: 'withdrawn', choice: 0 })
    expect(await ctx.box.inbox(agentAddress(coordinator))).toHaveLength(0)
    await expect(ctx.attention.answer(decision.id, 0)).rejects.toMatchObject({ code: 'ATTENTION_CLOSED' })
  } finally {
    await ctx.fiber.dispose()
  }
})

it('refuses a card the user could not read', async () => {
  const ctx = await mount()
  try {
    await expect(ctx.attention.ask({ ...ask, options: [ask.options[0]!] })).rejects.toMatchObject({ code: 'ATTENTION_INVALID' })
    await expect(ctx.attention.ask({ ...ask, recommended: 2 })).rejects.toMatchObject({ code: 'ATTENTION_INVALID' })
    await expect(ctx.attention.ask({ ...ask, question: 'x'.repeat(201) })).rejects.toMatchObject({ code: 'ATTENTION_INVALID' })
    expect(await ctx.attention.list()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})
