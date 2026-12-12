import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, systemPrompt, type AgentService, type LLMAdapter } from '@tnega/agent'
import { Context } from '@tnega/core'
import { memoryLocal } from '@tnega/memory-local'
import { SessionLog } from '@tnega/session'
import { tools, type ToolsService } from '@tnega/tools'
import { consolidateProjectMemory, toolMemory } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function setup() {
  const cwd = await mkdtemp(join(tmpdir(), 'tnega-tool-memory-'))
  directories.push(cwd)
  const root = new Context()
  await root.plugin(tools)
  await root.plugin(systemPrompt)
  await root.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'global.md') })
  await root.plugin(toolMemory)
  const session = new SessionLog(join(cwd, '.tnega', 'sessions', 'test.jsonl'))
  await session.init()
  return { root, session }
}

it('puts both memory scopes in the assembled prompt frame', async () => {
  const { root, session } = await setup()
  try {
    await root.memory.rememberGlobal('Prefers Chinese')
    await root.memory.writeProject('- Run pnpm lint')
    const text = (await root.get('systemPrompt').assemble()).text
    expect(text).toContain('Prefers Chinese')
    expect(text).toContain('Run pnpm lint')
    expect(text.split('Persistent memory:')).toHaveLength(2)
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('keeps the frame byte for byte across steps and runs when memory changes', async () => {
  const { root, session } = await setup()
  try {
    await root.memory.writeProject('- Use pnpm')
    const requests: string[][] = []
    const llm: LLMAdapter = { async complete(messages) {
      requests.push(messages.map(message => message.content))
      return requests.length % 2 === 1
        ? { content: '', toolCalls: [{ id: `check-${requests.length}`, name: 'check', arguments: {} }], finishReason: 'tool_calls' }
        : { content: 'done', finishReason: 'stop' }
    } }
    const registry: ToolsService = root.get('tools')
    registry.register({ schema: { name: 'check', description: 'Check', parameters: {} }, async execute() { return 'ok' } })
    root.provide('session', session)
    await root.plugin(agent, { session, llm })
    const service: AgentService = root.get('agent')
    await service.run({ text: 'go' })
    await root.memory.writeProject('- Run lint')
    await service.run({ messages: [...await session.deriveMessages(), { role: 'user', content: 'again' }] })
    expect(requests).toHaveLength(4)
    for (const request of requests) {
      expect(request[0]).toBe(requests[0]![0])
      expect(request.join('\n').split('Persistent memory:')).toHaveLength(2)
    }
    expect(requests[0]![0]).toContain('Use pnpm')
    expect(requests[3]!.join('\n')).not.toContain('Run lint')
    expect((await session.read()).filter(event => event.type === 'checkpoint')).toHaveLength(0)
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('allows global writes only during a turn with an explicit memory request', async () => {
  const { root, session } = await setup()
  try {
    root.emit('agent/turn-start', {
      input: { text: 'How does memory work?' }, messages: [], injected: new Map(),
    })
    const registry = root.get('tools') as ToolsService
    expect((await registry.execute('remember_global', { content: 'Prefers Chinese' })).ok).toBe(false)
    root.emit('agent/turn-start', {
      input: { text: '请记住我喜欢中文回复' }, messages: [], injected: new Map(),
    })
    expect((await registry.execute('remember_global', { content: 'Prefers Chinese' })).ok).toBe(true)
    expect(await root.memory.read('global')).toContain('Prefers Chinese')
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('curates project memory from compaction and skips an unchanged result', async () => {
  const { root, session } = await setup()
  try {
    const outputs = ['# Project memory\n\n- Use pnpm', 'NO_CHANGE']
    const llm: LLMAdapter = {
      async complete(messages) {
        expect(messages[1]?.content).toContain('User repeatedly asks for pnpm')
        return { content: outputs.shift() ?? 'NO_CHANGE', finishReason: 'stop' }
      },
    }
    expect(await consolidateProjectMemory(root.memory, llm, 'User repeatedly asks for pnpm')).toBe(true)
    expect(await root.memory.read('project')).toContain('Use pnpm')
    expect(await consolidateProjectMemory(root.memory, llm, 'User repeatedly asks for pnpm')).toBe(false)
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('records the memory in the frame and the request header', async () => {
  const { root, session } = await setup()
  try {
    await root.memory.rememberGlobal('Prefers Chinese replies')
    const llm: LLMAdapter = {
      async complete(messages) {
        expect(messages[0]?.content).toContain('Prefers Chinese replies')
        return { content: '你好', finishReason: 'stop' }
      },
    }
    root.provide('session', session)
    await root.plugin(agent, { session, llm })
    const service = root.get('agent') as AgentService
    await service.run({ text: '你好' })
    expect(session.requestHeader()?.system).toContain('Prefers Chinese replies')
    // The frame is durable history: the next run reuses it instead of re-reading memory.
    const derived = await session.deriveMessages()
    expect(derived[0]).toMatchObject({ role: 'system' })
    expect(derived[0]?.content).toContain('Prefers Chinese replies')
    expect(derived.slice(1).map(message => message.content)).toEqual(['你好', '你好'])
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('keeps an existing durable frame and leaves memory to the next compaction', async () => {
  const { root, session } = await setup()
  try {
    await root.memory.writeProject('- Use pnpm')
    await session.append('system/message', { content: 'Coding persona' })
    const llm: LLMAdapter = {
      async complete(messages) {
        expect(messages[0]?.content).toBe('Coding persona')
        return { content: 'done', finishReason: 'stop' }
      },
    }
    root.provide('session', session)
    await root.plugin(agent, { session, llm })
    const service = root.get('agent') as AgentService
    await service.run({ messages: [...await session.deriveMessages(), { role: 'user', content: 'go' }] })
    expect((await session.deriveMessages()).map(message => message.content))
      .toEqual(['Coding persona', 'go', 'done'])
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})
