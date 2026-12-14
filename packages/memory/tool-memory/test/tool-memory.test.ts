import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agent, agents, systemPrompt, type AgentService, type LLMAdapter } from '@tnega/agent'
import { Context } from '@tnega/core'
import { memoryLocal } from '@tnega/memory-local'
import { SessionLog } from '@tnega/session'
import { tools, type ToolsService } from '@tnega/tools'
import { consolidateProjectMemory, MEMORY_INDEX_LINES, memoryFrame, toolMemory } from '../src/index.js'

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

it('writes user memory only during a turn with an explicit memory request', async () => {
  const { root, session } = await setup()
  try {
    const registry = root.get('tools') as ToolsService
    const save = { command: 'write', scope: 'user', path: 'preferences.md', description: 'Read before replying', content: '- Prefers Chinese' }
    root.emit('agent/turn-start', { input: { text: 'How does memory work?' }, messages: [], injected: new Map() })
    const refused = await registry.execute('memory', save)
    expect(refused.ok).toBe(false)
    expect(await root.memory.list('global')).toEqual([])
    root.emit('agent/turn-start', { input: { text: '请记住我喜欢中文回复' }, messages: [], injected: new Map() })
    expect((await registry.execute('memory', save)).ok).toBe(true)
    expect(await root.memory.readFile('global', 'preferences.md')).toContain('- Prefers Chinese')
    // Workspace memory needs no such request.
    root.emit('agent/turn-start', { input: { text: 'We always use pnpm' }, messages: [], injected: new Map() })
    const workspace = await registry.execute('memory', { command: 'write', scope: 'workspace', path: 'conventions.md', description: 'Read before running commands', content: '- Use pnpm' })
    expect(workspace.ok).toBe(true)
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('lets a subagent read memory but not write it', async () => {
  const { root, session } = await setup()
  try {
    await root.plugin(agents)
    await root.memory.writeFile('project', 'conventions.md', { description: 'Read before running commands', body: '- Use pnpm' }, { author: 'agent' })
    const llm: LLMAdapter = { async complete() { return { content: 'done', finishReason: 'stop' } } }
    const child = await root.get('agents').create({ id: 'child', file: join(directories[0]!, 'child.jsonl'), llm, subagentMode: 'spawn', manualStreaming: true })
    try {
      const registry = root.get('tools') as ToolsService
      const read = await registry.execute('memory', { command: 'read', scope: 'workspace', path: 'conventions.md' }, { agentId: 'child' })
      expect(read.ok).toBe(true)
      const write = await registry.execute('memory', { command: 'edit', scope: 'workspace', path: 'conventions.md', old_text: 'pnpm', new_text: 'npm' }, { agentId: 'child' })
      expect(write.ok).toBe(false)
      expect(await root.memory.readFile('project', 'conventions.md')).toContain('- Use pnpm')
    } finally {
      await child.dispose()
    }
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('puts each core in full and one index line per topic file in the frame', async () => {
  const { root, session } = await setup()
  try {
    await root.memory.writeProject('- TypeScript strict')
    await root.memory.writeFile('project', 'decisions/auth.md', { description: 'Read when touching token storage', body: '- Tokens live in Postgres' }, { author: 'agent' })
    const frame = await memoryFrame(root.memory)
    expect(frame).toContain('<core>\n- TypeScript strict\n</core>')
    expect(frame).toContain('- decisions/auth.md: Read when touching token storage')
    // Bodies stay out of the frame; the model opens them with the tool.
    expect(frame).not.toContain('Tokens live in Postgres')
    expect(frame).not.toContain('<user-memory>')
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('caps the index and points at the rest', async () => {
  const { root, session } = await setup()
  try {
    for (let index = 0; index < MEMORY_INDEX_LINES + 3; index += 1) {
      await root.memory.writeFile('project', `topic-${String(index).padStart(3, '0')}.md`, { description: `Topic ${index}`, body: '- fact' }, { author: 'agent' })
    }
    const frame = await memoryFrame(root.memory)
    expect(frame.split('\n').filter(line => /^- topic-/.test(line))).toHaveLength(MEMORY_INDEX_LINES)
    expect(frame).toContain('(3 more: memory list)')
  } finally {
    await session.close()
    await root.fiber.dispose()
  }
})

it('keeps the frame byte for byte when the agent writes memory mid-session', async () => {
  const { root, session } = await setup()
  try {
    await root.memory.writeProject('- Use pnpm')
    const requests: string[] = []
    let step = 0
    const llm: LLMAdapter = { async complete(messages) {
      requests.push(messages[0]!.content)
      step += 1
      return step === 1
        ? { content: '', toolCalls: [{ id: 'save', name: 'memory', arguments: { command: 'write', scope: 'workspace', path: 'decisions.md', description: 'Read when touching auth', content: '- Tokens in Postgres' } }], finishReason: 'tool_calls' }
        : { content: 'saved', finishReason: 'stop' }
    } }
    root.provide('session', session)
    await root.plugin(agent, { session, llm })
    await (root.get('agent') as AgentService).run({ text: 'We decided tokens live in Postgres' })
    expect(requests).toHaveLength(2)
    expect(requests[1]).toBe(requests[0])
    expect(await root.memory.readFile('project', 'decisions.md')).toContain('- Tokens in Postgres')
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
