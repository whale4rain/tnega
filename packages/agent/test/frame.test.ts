import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { SessionLog, type ModelMessage } from '@tnega/session'
import { tools, type ToolsService } from '@tnega/tools'
import {
  agent,
  systemPrompt,
  type AgentFrameBuiltEvent,
  type AgentService,
  type LLMAdapter,
  type SystemPromptService,
} from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface Call { messages: ModelMessage[]; tools: Array<{ name: string; description: string }> }

async function setup(options: { limit?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-frame-'))
  directories.push(dir)
  const root = new Context()
  await root.plugin(tools)
  await root.plugin(systemPrompt)
  const prompts: SystemPromptService = root.get('systemPrompt')
  let note = 'note one'
  prompts.registerSection({ name: 'persona', order: 0, content: 'You are the test persona.' })
  prompts.registerContext({ name: 'note', order: 90, content: () => `Note: ${note}` })
  const registry: ToolsService = root.get('tools')
  let description = 'Check v1'
  // A tool whose description renders differently over time.
  registry.register({
    schema: { name: 'check', get description() { return description }, parameters: {} },
    async execute() { return 'ok' },
  })
  const calls: Call[] = []
  const llm: LLMAdapter = { async complete(messages, toolList) {
    const first = messages[0]
    if (first?.role === 'system' && first.content.startsWith('SUMMARIZE')) {
      return { content: 'summary text', finishReason: 'stop' }
    }
    calls.push({ messages: [...messages], tools: toolList.map(tool => ({ name: tool.schema.name, description: tool.schema.description })) })
    return calls.length % 2 === 1
      ? { content: '', toolCalls: [{ id: `c${calls.length}`, name: 'check', arguments: {} }], finishReason: 'tool_calls' }
      : { content: 'done', finishReason: 'stop' }
  } }
  const session = new SessionLog(join(dir, 'session.jsonl'))
  await session.init()
  root.provide('session', session)
  const frames: AgentFrameBuiltEvent[] = []
  root.on('agent/frame-built', (event: AgentFrameBuiltEvent) => { frames.push(event) })
  await root.plugin(agent, {
    session,
    llm,
    ...(options.limit ? {
      contextBudget: {
        limit: options.limit,
        compactRatio: 0.5,
        keepTokens: 1,
        summarize: async () => [{ role: 'system' as const, content: '[compressed conversation]\nsummary' }],
      },
    } : {}),
  })
  const service: AgentService = root.get('agent')
  const run = async (text: string) => {
    await service.run({ messages: [...await session.deriveMessages(), { role: 'user', content: text }] })
  }
  return {
    root, session, calls, frames, run,
    setNote: (value: string) => { note = value },
    setDescription: (value: string) => { description = value },
    dispose: async () => { await session.close(); await root.fiber.dispose() },
  }
}

it('keeps the system message and tool schemas byte for byte until the next frame', async () => {
  const t = await setup()
  try {
    await t.run('first')
    t.setNote('note two')
    t.setDescription('Check v2')
    await t.run('second')
    expect(t.calls).toHaveLength(4)
    for (const call of t.calls) {
      expect(call.messages[0]).toEqual({ role: 'system', content: 'You are the test persona.\n\nNote: note one' })
      expect(call.tools).toEqual([{ name: 'check', description: 'Check v1' }])
    }
    expect(t.frames.map(frame => frame.reason)).toEqual(['initial'])
    expect(t.frames[0]!.tools.map(tool => tool.name)).toEqual(['check'])
  } finally {
    await t.dispose()
  }
})

it('rebuilds a fresh frame at compaction and never loses the system prompt', async () => {
  const t = await setup({ limit: 200 })
  try {
    await t.run('first')
    t.setNote('note two')
    t.setDescription('Check v2')
    await t.run('x'.repeat(400))
    const last = t.calls.at(-1)!
    expect(last.messages[0]).toEqual({ role: 'system', content: 'You are the test persona.\n\nNote: note two' })
    expect(last.messages[1]).toMatchObject({ role: 'system', content: '[compressed conversation]\nsummary' })
    expect(last.tools).toEqual([{ name: 'check', description: 'Check v2' }])
    expect(t.frames[0]!.reason).toBe('initial')
    expect(t.frames.slice(1).map(frame => frame.reason)).toContain('compaction')
    expect(new Set(t.frames.slice(1).map(frame => frame.reason))).toEqual(new Set(['compaction']))
    expect(t.frames[1]!.system).toContain('note two')
    // The new frame is durable: a later run reuses it as is.
    const derived = await t.session.deriveMessages()
    expect(derived[0]).toEqual({ role: 'system', content: 'You are the test persona.\n\nNote: note two' })
    expect(derived.filter(message => message.content.includes('note one'))).toHaveLength(0)
  } finally {
    await t.dispose()
  }
})

it('adopts the live tool list when the registered set changes', async () => {
  const t = await setup()
  try {
    await t.run('first')
    const registry: ToolsService = t.root.get('tools')
    registry.register({ schema: { name: 'extra', description: 'Extra', parameters: {} }, async execute() { return 'ok' } })
    await t.run('second')
    expect(t.calls.at(-1)!.tools.map(tool => tool.name)).toEqual(['check', 'extra'])
    expect(t.frames.map(frame => frame.reason)).toEqual(['initial', 'tools'])
  } finally {
    await t.dispose()
  }
})
