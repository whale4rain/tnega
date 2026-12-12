import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { agent, systemPrompt, type AgentService, type LLMAdapter } from '@tnega/agent'
import { memoryLocal } from '@tnega/memory-local'
import { toolMemory } from '@tnega/tool-memory'
import { SessionLog } from '@tnega/session'
import { tools, type ToolsService } from '@tnega/tools'
import { readWorkspacePrompt, writeWorkspacePrompt, workspacePrompt } from '../src/index.js'

it('persists workspace instructions, refreshes assembly and can clear them', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-prompt-'))
  const root = new Context()
  try {
    await root.plugin(systemPrompt)
    await root.plugin(workspacePrompt, { workspace })
    expect(await readWorkspacePrompt(workspace)).toBe('')
    await writeWorkspacePrompt(workspace, '  Answer in Chinese.  ')
    expect((await root.get('systemPrompt').assemble()).text).toContain('Answer in Chinese.')
    expect(await readWorkspacePrompt(workspace)).toBe('Answer in Chinese.')
    await writeWorkspacePrompt(workspace, '')
    expect((await root.get('systemPrompt').assemble()).text).not.toContain('Answer in Chinese.')
    await expect(writeWorkspacePrompt(workspace, 'x'.repeat(32001))).rejects.toThrow('32000')
  } finally {
    await root.fiber.dispose()
    await rm(workspace, { recursive: true, force: true })
  }
})

it('keeps instructions in the frame and announces an edit once at the next run', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-prompt-memory-'))
  const root = new Context()
  const session = new SessionLog(join(workspace, 'session.jsonl'))
  try {
    await root.plugin(systemPrompt)
    await root.plugin(tools)
    await root.plugin(memoryLocal, { cwd: workspace, globalFile: join(workspace, 'global.md') })
    await root.plugin(toolMemory)
    await root.plugin(workspacePrompt, { workspace })
    await root.memory.writeProject('- Use pnpm')
    await writeWorkspacePrompt(workspace, 'Answer in Chinese.')
    const registry: ToolsService = root.get('tools')
    registry.register({ schema: { name: 'check', description: 'Check', parameters: {} }, async execute() { return 'ok' } })
    const requests: string[][] = []
    const llm: LLMAdapter = { async complete(messages) {
      requests.push(messages.map(message => message.content))
      return requests.length % 2 === 1
        ? { content: '', toolCalls: [{ id: `check-${requests.length}`, name: 'check', arguments: {} }], finishReason: 'tool_calls' }
        : { content: 'done', finishReason: 'stop' }
    } }
    root.provide('session', session)
    await root.plugin(agent, { session, llm })
    const service: AgentService = root.get('agent')
    const run = async (text: string) => {
      await service.run({ messages: [...await session.deriveMessages(), { role: 'user', content: text }] })
    }
    await run('go')
    await run('same instructions')
    await writeWorkspacePrompt(workspace, 'Answer in English.')
    await run('edited')
    await run('unchanged since')
    await writeWorkspacePrompt(workspace, '')
    await run('cleared')
    expect(requests).toHaveLength(10)
    const frame = requests[0]![0]!
    expect(frame).toContain('Answer in Chinese.')
    expect(frame).toContain('Use pnpm')
    for (const request of requests) expect(request[0]).toBe(frame)
    const notices = (await session.deriveMessages())
      .filter(message => message.role === 'system' && message.content !== frame)
      .map(message => message.content)
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('changed the workspace instructions')
    expect(notices[0]).toContain('Answer in English.')
    expect(notices[1]).toContain('cleared the workspace instructions')
    expect((await session.read()).filter(event => event.type === 'checkpoint')).toHaveLength(0)
  } finally {
    await session.close()
    await root.fiber.dispose()
    await rm(workspace, { recursive: true, force: true })
  }
})
