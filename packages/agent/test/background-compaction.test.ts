import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { SessionLog, type ModelMessage } from '@tnega/session'
import { tools, type ToolsService } from '@tnega/tools'
import {
  agent,
  type AgentCompactionSpan,
  type AgentContextCompactEvent,
  type AgentService,
  type LLMAdapter,
} from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/**
 * A 1000-token window, a tool that returns ~100 tokens a call, and a
 * summarizer that finishes only when the test releases it.
 */
async function setup(steps: number) {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-bg-compaction-'))
  directories.push(dir)
  const root = new Context()
  await root.plugin(tools)
  const registry: ToolsService = root.get('tools')
  registry.register({ schema: { name: 'read', description: 'Read', parameters: {} }, async execute() { return 'r'.repeat(400) } })
  const calls: ModelMessage[][] = []
  const llm: LLMAdapter = { async complete(messages) {
    calls.push([...messages])
    // A model takes a while to answer; that is the time a background summary uses.
    await new Promise(resolve => setTimeout(resolve, 20))
    return calls.length < steps
      ? { content: '', toolCalls: [{ id: `c${calls.length}`, name: 'read', arguments: {} }], finishReason: 'tool_calls' }
      : { content: 'done', finishReason: 'stop' }
  } }
  let release: () => void = () => {}
  const released = new Promise<void>(resolve => { release = resolve })
  const spans: Array<AgentCompactionSpan & { messages: readonly ModelMessage[] }> = []
  let summarizedAt = -1
  const session = new SessionLog(join(dir, 'session.jsonl'))
  await session.init()
  root.provide('session', session)
  const compacts: AgentContextCompactEvent[] = []
  root.on('agent/context-compact', (event: AgentContextCompactEvent) => { compacts.push(event) })
  await root.plugin(agent, {
    session,
    llm,
    contextBudget: {
      limit: 1000,
      earlyRatio: 0.3,
      compactRatio: 0.9,
      hardRatio: 0.95,
      keepTokens: 150,
      summarize: async (messages: readonly ModelMessage[], _usage: unknown, span: AgentCompactionSpan) => {
        spans.push({ ...span, messages })
        if (summarizedAt < 0) summarizedAt = calls.length
        await released
        return [{ role: 'system' as const, content: '[compressed conversation]\nbackground summary' }]
      },
    },
  })
  const service: AgentService = root.get('agent')
  return {
    session, calls, spans, compacts, release, service,
    summarizedAt: () => summarizedAt,
    dispose: async () => { await session.close(); await root.fiber.dispose() },
  }
}

it('writes the summary in the background and applies it at a later step', async () => {
  const t = await setup(8)
  try {
    const running = t.service.run({ text: 'go' })
    // The run keeps stepping while the summary is unfinished.
    while (t.calls.length < 4) await new Promise(resolve => setTimeout(resolve, 2))
    expect(t.summarizedAt()).toBeGreaterThan(0)
    expect(t.calls.length).toBeGreaterThan(t.summarizedAt())
    expect(t.compacts).toHaveLength(0)
    t.release()
    await running
    expect(t.compacts.length).toBeGreaterThanOrEqual(1)
    expect(t.compacts.every(event => event.background)).toBe(true)
    // It can share the run's cached prefix: what it summarizes extends the
    // last request, and it carries that request's tools.
    const first = t.spans[0]!
    const last = t.calls[t.summarizedAt() - 1]!
    expect(first.messages.slice(0, last.length)).toEqual(last)
    expect(first.messages.length).toBeGreaterThan(last.length)
    expect(first.request!.tools.map(tool => tool.schema.name)).toEqual(['read'])
    const after = t.calls.find(messages => messages.some(message => message.content.includes('background summary')))
    // Steps taken while it was written stay verbatim after it.
    expect(after!.findIndex(message => message.content.includes('background summary'))).toBe(0)
    expect(after!.filter(message => message.role === 'tool').length).toBeGreaterThan(0)
    // Cut inside the one long task: a user turn bridges the summary to the kept steps.
    expect(after![1]).toMatchObject({ role: 'user', content: expect.stringContaining('compacted mid-task') })
    expect(after![2]!.role).toBe('assistant')
  } finally {
    t.release()
    await t.dispose()
  }
})

it('finishes and applies a summary still being written when the run ends', async () => {
  const t = await setup(4)
  try {
    const running = t.service.run({ text: 'go' })
    while (t.calls.length < 4) await new Promise(resolve => setTimeout(resolve, 2))
    expect(t.compacts).toHaveLength(0)
    t.release()
    await running
    expect(t.compacts).toHaveLength(1)
    expect((await t.session.deriveMessages())[0]!.content).toContain('background summary')
  } finally {
    t.release()
    await t.dispose()
  }
})
