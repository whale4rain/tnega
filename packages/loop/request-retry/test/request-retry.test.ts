import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { tools } from '@tnega/tools'
import { agents, type AgentRegistry, type LLMAdapter, type LLMStreamEvent } from '@tnega/agent'
import { isTransientRequestError, requestRetry } from '../src/index.js'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))) })

class StatusError extends Error {
  constructor(readonly status: number, message: string, readonly partial = false) { super(message) }
}

async function run(failures: Error[]) {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-request-retry-'))
  dirs.push(dir)
  const root = new Context()
  await root.plugin(tools)
  await root.plugin(agents)
  await root.plugin(requestRetry, { baseDelayMs: 1 })
  let calls = 0
  const llm: LLMAdapter = {
    complete: async () => ({ content: 'unused', finishReason: 'stop' }),
    async *stream(): AsyncGenerator<LLMStreamEvent> {
      calls += 1
      yield { type: 'message_start', id: `m${calls}` }
      yield { type: 'message_delta', id: `m${calls}`, delta: 'The answer is' }
      const failure = failures.shift()
      if (failure) throw failure
      yield { type: 'message_delta', id: `m${calls}`, delta: ' 42.' }
      yield { type: 'message_stop', id: `m${calls}`, finishReason: 'stop' }
    },
  }
  const registry = root.get('agents') as AgentRegistry
  const handle = await registry.create({ id: 'a', file: join(dir, 's.jsonl'), llm })
  await handle.agent.followup({ text: 'what is it?' })
  await handle.agent.whenIdle()
  const events = await handle.agent.session.read()
  const messages = await handle.agent.session.deriveMessages()
  await handle.dispose()
  await root.fiber.dispose()
  return { calls, events, messages }
}

describe('request retry', () => {
  it('sends the step again after a stream broke halfway, and keeps only the whole answer', async () => {
    const { calls, events, messages } = await run([new StatusError(0, 'LLM stream failed: LLM stream ended before the response finished', true)])
    expect(calls).toBe(2)
    expect(messages.filter(message => message.role === 'assistant').map(message => message.content)).toEqual(['The answer is 42.'])
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(1)
    expect(events.find(event => event.type === 'turn/end')).toMatchObject({ payload: { finishReason: 'stop' } })
  })

  it('does not retry a refusal', async () => {
    const { calls, events } = await run([new StatusError(400, 'bad request')])
    expect(calls).toBe(1)
    expect(events.filter(event => event.type === 'llm/retry')).toHaveLength(0)
  })

  it('gives up after its retries', async () => {
    const broken = () => new StatusError(0, 'LLM stream failed: reset', true)
    const { calls } = await run([broken(), broken(), broken(), broken(), broken()])
    expect(calls).toBe(4)
  })

  it('tells passing failures from refusals', () => {
    expect(isTransientRequestError(new StatusError(0, 'x', true))).toBe(true)
    // Before any output the adapter has already retried it.
    expect(isTransientRequestError(new StatusError(429, 'x'))).toBe(false)
    expect(isTransientRequestError(new StatusError(401, 'x'))).toBe(false)
    expect(isTransientRequestError(new Error('LLM stream finished with error'))).toBe(true)
    expect(isTransientRequestError(new Error('something else'))).toBe(false)
  })
})
