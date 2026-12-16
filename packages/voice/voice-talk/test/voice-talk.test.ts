import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CompleteOptions, LLMAdapter, LLMStreamEvent } from '@tnega/agent'
import { Context } from '@tnega/core'
import type { ModelMessage } from '@tnega/session'
import type { ToolDefinition } from '@tnega/tools'
import { sessionStoreJsonl } from '@tnega/session-store-jsonl'
import { webServer } from '@tnega/web-kit'
import { parseVoiceTurns, voiceRequest, voiceTalkRoutes } from '../src/index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface Call { messages: readonly ModelMessage[]; tools: readonly ToolDefinition[]; options: CompleteOptions }

function adapter(events: LLMStreamEvent[], calls: Call[]): LLMAdapter {
  return {
    complete: async () => ({ finishReason: 'stop' }),
    async *stream(messages, tools, options): AsyncIterable<LLMStreamEvent> {
      calls.push({ messages, tools, options })
      yield* events
    },
  }
}

async function serve(events: LLMStreamEvent[]): Promise<{ url: string; calls: Call[]; workspace: string }> {
  const calls: Call[] = []
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-voice-'))
  const ctx = new Context()
  await ctx.plugin(webServer)
  await ctx.plugin(sessionStoreJsonl)
  await ctx.plugin(voiceTalkRoutes, { resolveAdapter: async () => adapter(events, calls) })
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const match = ctx.webServer.match(req.method ?? 'GET', url.pathname)
    if (match.kind !== 'route') { res.statusCode = 404; res.end(); return }
    void match.handler(req, res, url)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await ctx.fiber.dispose()
    await rm(workspace, { recursive: true, force: true })
  })
  const address = server.address()
  return { url: `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`, calls, workspace }
}

async function turn(url: string, workspace: string, body: unknown): Promise<{ status: number; frames: unknown[] }> {
  const response = await fetch(`${url}/api/voice/turn?workspace=${encodeURIComponent(workspace)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const text = await response.text()
  const frames: unknown[] = response.ok ? text.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join(''))) : []
  return { status: response.status, frames }
}

describe('voice talker', () => {
  it('streams spoken words fast: thinking off, a short cap, and hand_off as its only tool', async () => {
    const { url, calls, workspace } = await serve([
      { type: 'message_start', id: 'm' },
      { type: 'message_delta', id: 'm', delta: 'Hi there.' },
      { type: 'message_stop', id: 'm', finishReason: 'stop' },
    ])
    const { status, frames } = await turn(url, workspace, { turns: [{ role: 'user', content: 'Hello' }] })
    expect(status).toBe(200)
    expect(frames).toEqual([{ type: 'voice/delta', text: 'Hi there.' }, { type: 'voice/done' }])
    expect(calls[0]?.options).toMatchObject({ reasoning: 'off', maxTokens: 800 })
    expect(calls[0]?.tools.map(tool => tool.schema.name)).toEqual(['hand_off'])
  })

  it('turns a hand_off call into a hand-off frame for the client to send', async () => {
    const { url, workspace } = await serve([
      { type: 'toolcall_end', id: 'c', index: 0, name: 'hand_off', arguments: { task: ' Fix the failing voice tests. ' } },
      { type: 'message_stop', id: 'm', finishReason: 'tool_calls' },
    ])
    const { frames } = await turn(url, workspace, { turns: [{ role: 'user', content: 'Fix the tests' }] })
    expect(frames).toEqual([{ type: 'voice/handoff', task: 'Fix the failing voice tests.' }, { type: 'voice/done' }])
  })

  it('refuses a report without a session, and bad turns', async () => {
    const { url, workspace } = await serve([])
    expect((await turn(url, workspace, { turns: [], report: true })).status).toBe(400)
    expect((await turn(url, workspace, { turns: [{ role: 'assistant', content: 'x' }] })).status).toBe(400)
  })
})

describe('voice prompt', () => {
  it('tells the talker whether the agent works, and asks a report to sum up', () => {
    const messages = voiceRequest([{ role: 'user', content: 'How is it going?' }], { running: true })
    expect(messages[0]?.content).toContain('The agent is working on the conversation right now.')
    const report = voiceRequest([], { report: true, session: { messages: [{ role: 'assistant', content: 'Done: 3 tests fixed.' }] } })
    expect(report[0]?.content).toContain('Done: 3 tests fixed.')
    expect(report.at(-1)?.content).toMatch(/has finished/)
  })

  it('keeps the newest turns and cuts long ones', () => {
    const many = Array.from({ length: 40 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: 'x'.repeat(5000) }))
    many.push({ role: 'user', content: 'last' })
    const turns = parseVoiceTurns(many, false)
    expect(Array.isArray(turns) && turns.length).toBe(24)
    expect(Array.isArray(turns) && turns[0]?.content.length).toBe(4000)
  })
})
