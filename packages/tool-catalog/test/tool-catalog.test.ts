import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { tools, type ToolDefinition } from '@tnega/tools'
import { agents, type AgentRegistry, type AgentRequestEvent, type LLMAdapter, type LLMCompletion } from '@tnega/agent'
import type { ModelMessage } from '@tnega/session'
import {
  TOOLS_CHANGED_NAME,
  loadedToolNames,
  namePattern,
  renderCatalog,
  searchTools,
  toolCatalog,
} from '../src/index.js'

const dirs: string[] = []
const roots: Context[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => root.fiber.dispose()))
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

const tool = (name: string, description = `${name} tool.`): ToolDefinition => ({
  schema: { name, description, parameters: { type: 'object', properties: { x: { type: 'string' } } } },
  execute: () => `${name} ran`,
})
const call = (name: string, args: unknown, id: string): LLMCompletion => ({
  content: '', toolCalls: [{ id, name, arguments: args }], finishReason: 'tool_calls',
})
const answer = (content: string): LLMCompletion => ({ content, finishReason: 'stop' })

interface Seen { tools: string[]; messages: ModelMessage[]; catalog: string }

async function run(reply: (seen: Seen, index: number, root: Context) => LLMCompletion | Promise<LLMCompletion>, hidden: readonly string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-tool-catalog-'))
  dirs.push(dir)
  const root = new Context()
  roots.push(root)
  await root.plugin(tools)
  await root.plugin(agents)
  await root.plugin(toolCatalog)
  // A role that may not see some tools narrows the request after the catalog asked for it.
  if (hidden.length) root.on('agent/request', (request: AgentRequestEvent) => ({ ...request, tools: request.tools.filter(item => !hidden.includes(item.schema.name)) }))
  const registry = root.get('tools')
  registry.register(tool('read_file', 'Read a file.'))
  registry.register(tool('browser_click', 'Click an element on the page.'))
  registry.register(tool('browser_navigate', 'Open a URL in the browser.'))
  registry.register(tool('mcp__github__create_issue', 'Create a GitHub issue.'))
  const seen: Seen[] = []
  const llm: LLMAdapter = {
    async complete(messages, offered) {
      const entry = {
        tools: offered.map(item => item.schema.name),
        messages: messages.map(message => ({ ...message })),
        catalog: offered.find(item => item.schema.name === 'tool_search')?.schema.description ?? '',
      }
      seen.push(entry)
      return reply(entry, seen.length - 1, root)
    },
  }
  const agentRegistry = root.get('agents') as AgentRegistry
  const handle = await agentRegistry.create({ id: 'a', file: join(dir, 's.jsonl'), llm })
  await handle.agent.followup({ text: 'go' })
  await handle.agent.whenIdle()
  const events = await handle.agent.session.read()
  await handle.dispose()
  return { seen, events }
}

describe('catalog helpers', () => {
  it('matches exact names and families', () => {
    const matches = namePattern(['mcp__*', 'office_read'])
    expect(matches('mcp__x__y')).toBe(true)
    expect(matches('office_read')).toBe(true)
    expect(matches('office_edit')).toBe(false)
  })

  it('lists short catalogs per tool and groups long ones by family', () => {
    expect(renderCatalog([{ name: 'b', description: 'Second. More text.' }, { name: 'a', description: 'First.' }]))
      .toBe('- a: First.\n- b: Second.')
    expect(renderCatalog([{ name: 'n', description: 'Open a URL, e.g. https://x.dev. Then more.' }])).toBe('- n: Open a URL, e.g. https://x.dev.')
    const many = Array.from({ length: 45 }, (_, index) => ({ name: `mcp__srv_one__t${index}`, description: 'x' }))
    expect(renderCatalog(many)).toMatch(/^- mcp__srv_one__\* \(45\): t0, t1, /u)
  })

  it('selects exact names and ranks keywords, name hits first', () => {
    const all = [tool('browser_click', 'Click.'), tool('browser_navigate', 'Open a page.'), tool('mcp__gh__issue', 'Click through issues.')]
    expect(searchTools('select:browser_navigate,nope', all)).toEqual({ matches: [all[1]], missing: ['nope'] })
    expect(searchTools('click', all).matches.map(item => item.schema.name)).toEqual(['browser_click', 'mcp__gh__issue'])
    expect(searchTools('+browser open', all).matches.map(item => item.schema.name)).toEqual(['browser_navigate', 'browser_click'])
  })

  it('reads loads from tool_search results and direct calls, in order', () => {
    const messages: ModelMessage[] = [
      { role: 'assistant', content: '', tool_calls: [{ id: '1', name: 'tool_search', arguments: {} }, { id: '2', name: 'x_direct', arguments: {} }] },
      { role: 'tool', content: '{"loaded":["b_tool","a_tool"],"tools":[]}', tool_call_id: '1', name: 'tool_search' },
      { role: 'tool', content: 'ok', tool_call_id: '2', name: 'x_direct' },
      { role: 'assistant', content: '', tool_calls: [{ id: '3', name: 'tool_search', arguments: {} }] },
      { role: 'tool', content: 'error: bad', tool_call_id: '3', name: 'tool_search', toolOk: false },
    ]
    expect(loadedToolNames(messages, name => name !== 'read_file')).toEqual(['x_direct', 'b_tool', 'a_tool'])
  })
})

describe('deferred tool loading', () => {
  it('offers the catalog instead of deferred tools, then appends what tool_search loaded', async () => {
    const { seen, events } = await run((_seen, index) => [
      call('tool_search', { query: 'select:browser_navigate' }, 's1'),
      call('browser_navigate', { x: 'https://example.com' }, 'n1'),
      answer('done'),
    ][index]!)
    expect(seen[0]!.tools).toEqual(['tool_search', 'read_file'])
    // The catalog rides in tool_search's own description.
    const first = seen[0]!
    expect(first.tools).not.toContain('browser_navigate')
    // Loaded tools come after the frame's own, so the head of the list is unchanged.
    expect(seen[1]!.tools).toEqual(['tool_search', 'read_file', 'browser_navigate'])
    expect(seen[2]!.tools).toEqual(['tool_search', 'read_file', 'browser_navigate'])
    const results = events.flatMap(event => event.type === 'tool/result' ? [event.payload] : [])
    expect(results.map(result => [result.name, result.ok])).toEqual([['tool_search', true], ['browser_navigate', true]])
    // The header the Session recorded is what the model got.
    const headers = events.flatMap(event => event.type === 'request/header' ? [event.payload.tools?.map(item => item.name)] : [])
    expect(headers.at(-1)).toEqual(['tool_search', 'read_file', 'browser_navigate'])
  })

  it('puts the catalog in tool_search and keeps it fixed while tools change', async () => {
    const { seen } = await run(async (_seen, index, root) => {
      if (index === 0) {
        root.get('tools').register(tool('mcp__slack__post', 'Post to Slack.'))
        // A frame rebuilt because tools changed keeps the catalog.
        root.emit('agent/frame-built', { agentId: 'a', reason: 'tools' })
      }
      if (index === 1) root.emit('agent/frame-built', { agentId: 'a', reason: 'compaction' })
      return index < 2 ? call('read_file', { x: String(index) }, `r${index}`) : answer('done')
    })
    // A compaction frame rebuilds it from what is there now.
    expect(seen[2]!.catalog).toContain('mcp__slack__post')
    expect(seen[0]!.catalog).toContain('- browser_click: Click an element on the page.')
    expect(seen[0]!.catalog).toContain('- mcp__github__create_issue: Create a GitHub issue.')
    // A tool that arrives mid-frame is told at the tail, not written into the head.
    expect(seen[1]!.catalog).toBe(seen[0]!.catalog)
  })

  it('announces tools that came and went at the tail, as a system note', async () => {
    const { seen, events } = await run(async (_seen, index, root) => {
      if (index === 0) {
        root.get('tools').register(tool('mcp__slack__post', 'Post to Slack.'))
        return call('read_file', { x: 'a' }, 'r1')
      }
      return answer('done')
    })
    const tail = seen[1]!.messages.at(-1)!
    expect(tail).toMatchObject({ role: 'system', name: TOOLS_CHANGED_NAME })
    expect(tail.content).toContain('mcp__slack__post')
    // The new deferred tool is not pushed into the list; it waits for a load.
    expect(seen[1]!.tools).toEqual(['tool_search', 'read_file'])
    // The notice is durable, so a replay sees what the model saw.
    expect(events.some(event => event.type === 'system/message' && event.payload.name === TOOLS_CHANGED_NAME)).toBe(true)
    // Told once.
    expect(seen[1]!.messages.filter(message => message.name === TOOLS_CHANGED_NAME)).toHaveLength(1)
  })

  it('says when nothing matched and what is already offered', async () => {
    const { events } = await run((_seen, index) => [
      call('tool_search', { query: 'select:read_file,nope' }, 's1'),
      answer('done'),
    ][index]!)
    const result = events.find(event => event.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.payload.output).toMatchObject({
      loaded: [],
      note: 'Already in your tool list: read_file. No tool named: nope.',
    })
  })

  it('never loads or lists a tool the Agent may not see', async () => {
    const { seen, events } = await run((_seen, index) => [
      call('tool_search', { query: 'select:browser_navigate,browser_click' }, 's1'),
      answer('done'),
    ][index]!, ['browser_navigate'])
    expect(seen[0]!.catalog).not.toContain('browser_navigate')
    expect(seen[1]!.tools).toEqual(['tool_search', 'read_file', 'browser_click'])
    const result = events.find(event => event.type === 'tool/result')
    expect(result?.type === 'tool/result' && result.payload.output).toMatchObject({ loaded: ['browser_click'], note: 'No tool named: browser_navigate.' })
  })
})
