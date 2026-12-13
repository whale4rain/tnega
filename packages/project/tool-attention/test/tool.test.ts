import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { tools } from '../../../tools/src/index.js'
import { blackboardLocal } from '../../blackboard-local/src/index.js'
import { boxBlackboard } from '../../box-blackboard/src/index.js'
import { attentionBlackboard } from '../../attention-blackboard/src/index.js'
import { toolAttention } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 50,
  })))
})

async function mount(): Promise<Context> {
  const root = await mkdtemp(join(tmpdir(), 'tnega-tool-attention-'))
  directories.push(root)
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(blackboardLocal, { root })
  await ctx.plugin(boxBlackboard, { projectId: '22222222-2222-4222-8222-222222222222' })
  await ctx.plugin(attentionBlackboard)
  await ctx.plugin(toolAttention)
  return ctx
}

it('asks with a card bound to the calling Agent and closes it again', async () => {
  const ctx = await mount()
  try {
    const asked = await ctx.tools.execute('ask_user', {
        question: 'Publish the page now?',
        options: [{ label: 'Publish', consequence: 'Anyone with the link can read it.' }, { label: 'Keep private', consequence: 'Only you can open it.' }],
        recommended: 1,
        reason: 'Nothing says who should read it yet.',
    }, { agentId: 'coordinator', callId: 'call-1' })
    expect(asked.ok).toBe(true)
    const [decision] = await ctx.attention.list({ open: true })
    expect(decision).toMatchObject({ askedBy: 'coordinator', recommended: 1, reason: 'Nothing says who should read it yet.' })

    const closed = await ctx.tools.execute('close_decision', { decision_id: decision!.id, option: 1 }, { agentId: 'coordinator', callId: 'call-2' })
    expect(closed.ok).toBe(true)
    expect(await ctx.attention.list({ open: true })).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})
