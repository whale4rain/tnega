import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { AgentLoop, LLMAdapter } from '@tnega/agent'
import type { ModelMessage, SessionLog } from '@tnega/session'
import type { ToolsService } from '@tnega/tools'
import { createAgentRuntime } from '../src/index.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * The whole path: a long session compacts, the summary indexes the turns it
 * replaced by their log seqs, the frame is rebuilt fresh, and `recall` reads
 * the original tool output back from the log.
 */
it('compacts into an indexed summary that recall can read back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-compaction-recall-'))
  dirs.push(dir)
  const requests: Array<{ messages: readonly ModelMessage[]; tools: string[] }> = []
  let step = 0
  const llm: LLMAdapter = { async complete(messages, tools) {
    const system = messages[0]?.role === 'system' ? messages[0].content : ''
    if (system.startsWith('You are a context summarization')) return { content: '## Goal\nKeep going', finishReason: 'stop' }
    if (system.startsWith('Maintain a concise project memory')) return { content: 'NO_CHANGE', finishReason: 'stop' }
    if (system.startsWith('You check on')) return { content: 'NO', finishReason: 'stop' }
    requests.push({ messages, tools: tools.map(tool => tool.schema.name) })
    step += 1
    return step === 1
      ? { content: '', toolCalls: [{ id: 'probe', name: 'probe', arguments: { path: 'src/lease.ts' } }], finishReason: 'tool_calls' }
      : { content: `answer ${step} ${'z'.repeat(3_000)}`, finishReason: 'stop' }
  } }
  let compacted = false
  for (let run = 0; run < 6 && !compacted; run += 1) {
    const runtime = await createAgentRuntime({ cwd: dir, sessionFile: join(dir, 's.jsonl'), llm, contextWindow: 6_000 })
    try {
      const registry: ToolsService = runtime.root.get('tools')
      if (!registry.list().some(tool => tool.schema.name === 'probe')) {
        registry.register({ schema: { name: 'probe', description: 'Probe a file', parameters: {} }, execute: () => 'LEASE_TTL = 30' })
      }
      const session: SessionLog = runtime.root.get('session')
      const loop: AgentLoop = runtime.root.get('agentLoop')
      await loop({ messages: [...await session.deriveMessages(), { role: 'user', content: `q${run} ${'y'.repeat(2_000)}` }] })
      const last = requests.at(-1)!
      if (String(last.messages[1]?.content).startsWith('[compressed conversation]')) {
        compacted = true
        expect(last.messages[0]?.content).toMatch(/^You are Tnega/)
        const summary = String(last.messages[1]?.content)
        expect(summary).toContain('## Goal\nKeep going')
        expect(summary).toContain('## Index of compacted messages')
        const line = summary.split('\n').find(text => text.includes('"q0 '))
        expect(line).toContain('probe src/lease.ts')
        expect(last.tools).toContain('recall')
        const ref = /^(#\d+-\d+)/.exec(line ?? '')?.[1]
        const result = await registry.execute('recall', { ref })
        expect(result.ok).toBe(true)
        expect(JSON.stringify(result)).toContain('LEASE_TTL = 30')
      }
    } finally {
      await runtime.dispose()
    }
  }
  expect(compacted).toBe(true)
}, 60_000)
