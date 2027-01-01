import { describe, expect, it } from 'vitest'
import { parseSseFrame } from '../src/api.js'
import { applyStream, beginRun, fromEvents, keepPendingSteers, keepUnchanged, noteSettingChange, noteSteer, presentOutcome, presentRun, settingChangeText, type Entry } from '../src/timeline.js'
import { presentTool, readableOutput } from '../src/tools.js'
import type { SessionEvent, StreamEvent } from '../src/types.js'

let seq = 0
function ev<T extends SessionEvent['type']>(type: T, payload: Extract<SessionEvent, { type: T }>['payload'], id = `e${++seq}`): SessionEvent {
  return { id, seq, ts: seq, type, payload } as SessionEvent
}

const SUB = '0f8f6c1e-3b0a-4a39-9d7e-7f1d2a3b4c5d'

describe('fromEvents', () => {
  it('times each turn from its start to its end', () => {
    const at = (event: SessionEvent, ts: number): SessionEvent => ({ ...event, ts })
    const entries = fromEvents([
      at(ev('turn/start', { turn: 1 }), 1000),
      at(ev('user/message', { content: 'go' }), 1000),
      at(ev('assistant/message', { content: 'Working on it.' }), 5000),
      at(ev('assistant/message', { content: 'Done.' }), 9000),
      at(ev('turn/end', { turn: 1, finishReason: 'stop' }), 12000),
      // A later event (a setting, a note) does not move a closed turn's end.
      at(ev('turn/start', { turn: 2 }), 60000),
    ])
    expect(entries[1]).toMatchObject({ kind: 'agent', startedAt: 1000, endedAt: 12000 })
    const live = beginRun([], 'again', 70000)
    expect(live[1]).toMatchObject({ kind: 'agent', startedAt: 70000 })
    expect(applyStream(live, { type: 'done' }).at(-1)).toMatchObject({ status: 'done', endedAt: expect.any(Number) })
  })

  it('shows the loop guard as notices, not as user messages', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'go' }),
      ev('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'grep', arguments: {} }] }),
      ev('user/message', { content: 'You have called grep 3 times.', name: 'plugin:loop-guard' }),
      ev('user/message', { content: 'Stop here.', name: 'plugin:loop-guard:park' }),
    ])
    expect(entries.map(entry => entry.kind)).toEqual(['user', 'agent'])
    expect(entries[1]).toMatchObject({ blocks: [
      { kind: 'tool' },
      { kind: 'notice', tone: 'info', process: true, text: 'Noticed the agent repeating itself and nudged it' },
      { kind: 'notice', tone: 'warn', text: 'Paused the agent: it was stuck, so it reports instead' },
    ] })
  })

  it('shows a background job reporting back as a notice in the turn it wakes, not as a user message', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'start the dev server' }),
      ev('assistant/message', { content: 'Started it.' }),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
      ev('turn/start', { turn: 2 }),
      ev('user/message', { content: 'Background job job_1 (npm run dev) finished: failed. Collect its result with job_output.', name: 'plugin:tool-jobs' }),
      ev('assistant/message', { content: 'The server failed.' }),
      ev('turn/end', { turn: 2, finishReason: 'stop' }),
      ev('turn/start', { turn: 3 }),
      ev('user/message', { content: 'Some future plugin note\nwith detail', name: 'plugin:something-new' }),
    ])
    expect(entries.map(entry => entry.kind)).toEqual(['user', 'agent', 'agent', 'agent'])
    expect(entries[2]).toMatchObject({ blocks: [
      { kind: 'notice', tone: 'info', text: 'Background job failed: npm run dev' },
      { kind: 'text', text: 'The server failed.' },
    ] })
    expect(entries[3]).toMatchObject({ blocks: [{ kind: 'notice', process: true, text: 'Some future plugin note' }] })
  })

  it('does not split Agent activity at request rewrite checkpoints', () => {
    const entries = fromEvents([
      ev('user/message', { content: 'go' }),
      ev('assistant/message', { content: 'Checking' }),
      ev('checkpoint', {}),
      ev('tool/call', { id: 'call', name: 'get_goal', arguments: {} }),
    ])
    expect(entries.map(entry => entry.kind)).toEqual(['user', 'agent'])
    expect(entries[1]).toMatchObject({ blocks: [{ kind: 'text' }, { kind: 'tool' }] })
  })

  it('keeps the thought behind the final answer beside it and folds earlier ones into the process', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('assistant/message', { content: '', reasoning: 'List first.', toolCalls: [{ id: 'c1', name: 'shell', arguments: { command: 'ls' } }] }, 'a1'),
      ev('tool/call', { id: 'c1', name: 'shell', arguments: { command: 'ls' } }),
      ev('tool/result', { id: 'r1', toolCallId: 'c1', name: 'shell', ok: true, output: 'a.ts' }),
      ev('assistant/message', {
        content: 'One file.', reasoning: 'Only a.ts.',
        stream: [
          { time: 1000, chunk: { type: 'message_start' } },
          { time: 1000, chunk: { type: 'reasoning_delta' } },
          { time: 4200, chunk: { type: 'reasoning_delta' } },
          { time: 4500, chunk: { type: 'message_delta' } },
        ],
      }, 'a2'),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
    ])
    const entry = entries.find(item => item.kind === 'agent')
    if (!entry || entry.kind !== 'agent') throw new Error('Missing agent')
    expect(entry.blocks.map(block => block.kind)).toEqual(['reasoning', 'tool', 'reasoning', 'text'])
    expect(entry.blocks[2]).toEqual({ kind: 'reasoning', id: 'reasoning-a2', text: 'Only a.ts.', durationMs: 3500 })
    const view = presentRun(entry)
    expect(view.visible.map(block => block.id)).toEqual(['reasoning-a2', 'a2'])
    expect(view.process.map(block => block.id)).toEqual(['reasoning-a1', 'tool-c1'])
    expect(presentOutcome(entry, false).visible.map(block => block.id)).toEqual(['reasoning-a2', 'a2'])
  })

  it('nests PTC dispatches below their outer tool without creating top-level tool messages', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('tool/call', { id: 'outer', name: 'run_code', arguments: { code: 'await tools.shell({command:"cargo test"})' } }),
      ev('meta', { kind: 'ptc/dispatch-start', parentCallId: 'outer', callId: 'child', name: 'shell', input: { command: 'cargo test' } }),
      ev('meta', { kind: 'ptc/dispatch', parentCallId: 'outer', callId: 'child', name: 'shell', ok: false, result: { error: { message: 'Tests failed' }, durationMs: 42 } }),
      ev('tool/result', { id: 'outer-result', toolCallId: 'outer', name: 'run_code', ok: false }),
      ev('meta', { kind: 'ptc/dispatch-start', parentCallId: 'missing', callId: 'orphan', name: 'read_file', input: {} }),
    ])
    const entry = entries.find(item => item.kind === 'agent')
    if (!entry || entry.kind !== 'agent') throw new Error('Missing agent')
    expect(entry.blocks).toHaveLength(1)
    expect(entry.blocks[0]).toMatchObject({ kind: 'tool', tool: { callId: 'outer', children: [{ callId: 'child', name: 'shell', args: { command: 'cargo test' }, status: 'error', error: 'Tests failed', durationMs: 42 }] } })
  })
  it('hides successful automatic approval notices while preserving fallback reasons', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('meta', { kind: 'approval/review', decision: 'allow', tool: 'shell', reason: 'Tests requested' }),
      ev('meta', { kind: 'approval/review', decision: 'ask', tool: 'http_get', reason: 'Destination uncertain' }),
      ev('assistant/message', { content: 'Done' }, 'answer'),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
    ])
    const entry = entries.find(item => item.kind === 'agent')
    if (!entry || entry.kind !== 'agent') throw new Error('Missing agent')
    const view = presentRun(entry)
    expect(entry.blocks).not.toContainEqual(expect.objectContaining({ text: expect.stringContaining('自动审批已通过') }))
    expect(view.visible).toContainEqual(expect.objectContaining({ text: '需要你确认：http_get — Destination uncertain' }))
  })
  it.each([
    ['low', 'Risk confidence 0.4 is below 0.85', '初步判断为低风险，但还不够确定，需要你确认。'],
    ['medium', 'Conflict probability 0.1 exceeds 0.05', '操作可能与你的要求或约束冲突，需要你确认。'],
    ['high', 'Risk confidence 0.4 is below 0.85', '初步判断为高风险，但还不够确定，需要你确认。'],
    ['low', 'Risk confidence 0.4 is below 0.85; Conflict probability 0.3 exceeds 0.2', '操作可能与你的要求或约束冲突，需要你确认。'],
    ['low', 'No human task is available', '缺少你的任务指示，需要你确认。'],
    [undefined, 'Automatic reviewer is unavailable; human review is required.', '自动审批暂不可用，需要你确认。'],
    [undefined, 'Automatic review was cancelled or timed out.', '自动审批已取消或超时，需要你确认。'],
  ])('explains automatic approval fallback without audit numbers (%s, %s)', (risk, reason, explanation) => {
    const payload = { kind: 'approval/review', decision: 'ask', tool: 'shell', risk, reason, scores: { riskConfidence: 0.4, conflict: 0.1 } }
    const entries = fromEvents([ev('meta', payload)])
    const entry = entries.find(item => item.kind === 'agent')
    if (!entry || entry.kind !== 'agent') throw new Error('Missing agent')
    expect(entry.blocks).toContainEqual(expect.objectContaining({ text: `需要你确认：shell — ${explanation}` }))
    expect(payload.reason).toBe(reason)
    expect(payload.scores).toEqual({ riskConfidence: 0.4, conflict: 0.1 })
  })
  it('keeps activity visible when a checkpoint separates it from the final reply', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('assistant/message', { content: 'Final reply' }, 'answer'),
      ev('checkpoint', { summary: 'Compacted context' }),
      ev('tool/call', { id: 'late', name: 'read_file', arguments: {} }),
      ev('tool/result', { id: 'result', toolCallId: 'late', name: 'read_file', ok: true }),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
    ])
    const latest = [...entries].reverse().find(entry => entry.kind === 'agent')
    if (!latest || latest.kind !== 'agent') throw new Error('Missing agent')
    expect(presentRun(latest).process).toEqual([])
    expect(presentRun(latest).visible).toHaveLength(1)
  })

  it('keeps final reply, failed tools, notices and edited files outside the collapsed process', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('assistant/message', { content: 'Working', toolCalls: [{ id: 'c', name: 'read_file', arguments: {} }] }),
      ev('tool/result', { id: 'r', toolCallId: 'c', name: 'read_file', ok: false, error: { message: 'Missing file', name: 'Error' } }),
      ev('llm/retry', { retryId: 'retry', retry: 1, delayMs: 0 }),
      ev('assistant/message', { content: 'Done' }, 'answer'),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
      ev('meta', { kind: 'files/edited', files: ['a.ts'] }),
    ])
    const entry = entries.find(entry => entry.kind === 'agent')
    if (!entry || entry.kind !== 'agent') throw new Error('Missing agent')
    // A missing file is feedback for the model, so it folds into the process.
    expect(presentRun(entry).process.map(block => block.kind)).toEqual(['text', 'tool'])
    expect(presentRun(entry).visible.map(block => block.kind)).toEqual(['notice', 'text', 'files'])
    expect(presentRun({ ...entry, status: 'running' }).process).toEqual([])
  })

  it('keeps tool failures a person must act on outside the collapsed process', () => {
    const entry = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('assistant/message', { content: 'Working', toolCalls: [{ id: 'c', name: 'shell', arguments: {} }] }),
      ev('tool/result', { id: 'r', toolCallId: 'c', name: 'shell', ok: false, error: { message: 'no sandbox', name: 'SandboxUnavailableError' } }),
      ev('assistant/message', { content: 'Done' }, 'answer'),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
    ]).find(entry => entry.kind === 'agent')
    if (!entry || entry.kind !== 'agent') throw new Error('Missing agent')
    expect(presentRun(entry).visible.map(block => block.kind)).toEqual(['tool', 'text'])
  })

  it('does not infer a final answer from a tool call or interrupted final assistant message', () => {
    for (const payload of [
      { content: 'Need tool', toolCalls: [{ id: 'c', name: 'read_file', arguments: {} }] },
      { content: 'Partial', interrupted: true },
    ]) {
      const entry = fromEvents([
        ev('turn/start', { turn: 1 }),
        ev('assistant/message', { content: 'Earlier answer' }),
        ev('assistant/message', payload),
        ev('turn/end', { turn: 1, finishReason: 'stop' }),
      ]).find(entry => entry.kind === 'agent')
      expect(entry).not.toHaveProperty('summary')
    }
  })

  it('separates completed Agent Runs without new user input and derives legacy final replies', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'Continue the goal' }),
      ev('assistant/message', { content: 'Checking', toolCalls: [{ id: 'c', name: 'read_file', arguments: {} }] }, 'a1'),
      ev('tool/result', { id: 'r', toolCallId: 'c', name: 'read_file', ok: true }),
      ev('assistant/message', { content: 'First result' }, 'a2'),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
      ev('meta', { kind: 'run/summary', turn: 1, summary: 'First result', sourceMessageId: 'a2' }),
      ev('turn/start', { turn: 2 }),
      ev('assistant/message', { content: 'Second result' }, 'a3'),
      ev('turn/end', { turn: 2, finishReason: 'stop' }),
    ])
    const agents = entries.filter(entry => entry.kind === 'agent')
    expect(agents).toHaveLength(2)
    expect(agents[0]).toMatchObject({ turn: 1, summary: { text: 'First result', sourceMessageId: 'a2' } })
    expect(agents[1]).toMatchObject({ turn: 2, summary: { text: 'Second result', sourceMessageId: 'a3' } })
  })

  it('never collapses open, cancelled, failed or capped runs, even with stale metadata', () => {
    for (const finishReason of ['cancelled', 'error', 'max_steps', 'length']) {
      const entries = fromEvents([
        ev('turn/start', { turn: 1 }),
        ev('assistant/message', { content: 'Partial' }, 'partial'),
        ev('turn/end', { turn: 1, finishReason }),
        ev('meta', { kind: 'run/summary', turn: 1, summary: 'Partial', sourceMessageId: 'partial' }),
      ])
      expect(entries.find(entry => entry.kind === 'agent')).not.toHaveProperty('summary')
    }
    expect(fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('assistant/message', { content: 'Streaming' }),
    ]).find(entry => entry.kind === 'agent')).not.toHaveProperty('summary')
  })

  it('folds everything between user messages into one agent turn', () => {
    const entries = fromEvents([
      ev('user/message', { content: 'fix the bug' }, 'u1'),
      ev('assistant/message', { content: 'Looking.', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }] }, 'a1'),
      ev('tool/call', { id: 'c1', name: 'read_file', arguments: { path: 'a.ts' } }),
      ev('tool/result', { id: 'r1', toolCallId: 'c1', name: 'read_file', ok: true, output: 'code', durationMs: 12 }),
      ev('assistant/message', { content: 'Fixed.' }, 'a2'),
      ev('user/message', { content: 'thanks' }, 'u2'),
    ])
    expect(entries.map(e => e.kind)).toEqual(['user', 'agent', 'user'])
    const agent = entries[1] as Extract<Entry, { kind: 'agent' }>
    expect(agent.blocks.map(b => b.kind)).toEqual(['text', 'tool', 'text'])
    expect(agent.forkId).toBe('a2')
    const tool = agent.blocks[1]
    expect(tool?.kind === 'tool' && tool.tool).toMatchObject({ status: 'ok', output: 'code', durationMs: 12 })
  })

  it('ignores system prompts and hidden bookkeeping', () => {
    const entries = fromEvents([
      ev('system/message', { content: 'you are a coding agent' }),
      ev('other', {}),
      ev('user/message', { content: 'hi' }),
    ])
    expect(entries).toHaveLength(1)
  })

  it('attaches subagent replies to their card instead of showing them as user messages', () => {
    const entries = fromEvents([
      ev('user/message', { content: 'research' }),
      ev('tool/call', { id: 's1', name: 'spawn_subagent', arguments: { task: 'look into X', label: 'Researcher' } }),
      ev('tool/result', { id: 'r', toolCallId: 's1', name: 'spawn_subagent', ok: true, output: `Started subagent ${SUB}` }),
      ev('user/message', { content: 'partial finding', name: `agent:${SUB}` }),
      ev('user/message', { content: `Subagent ${SUB} completed: final answer` }),
    ])
    expect(entries.map(e => e.kind)).toEqual(['user', 'agent'])
    const block = (entries[1] as Extract<Entry, { kind: 'agent' }>).blocks[0]
    expect(block?.kind).toBe('subagent')
    if (block?.kind !== 'subagent') return
    expect(block.agent).toMatchObject({ id: SUB, label: 'Researcher', status: 'ready', replies: ['partial finding', 'final answer'] })
  })

  it('marks cancelled turns and renders checkpoints, edits and slash results', () => {
    const entries = fromEvents([
      ev('user/message', { content: 'go' }),
      ev('assistant/message', { content: 'Start' }),
      ev('turn/end', { turn: 1, interrupted: true, cancelCause: { type: 'user' } }),
      ev('meta', { kind: 'files/edited', files: [{ path: 'src/a.ts', additions: 3, deletions: 1 }] }),
      ev('checkpoint', { summary: 'earlier work', tokensBefore: 1200 }),
      ev('meta', { kind: 'slash', command: '/skills', args: [], result: { kind: 'text', text: 'none' } }),
    ])
    const agent = entries[1] as Extract<Entry, { kind: 'agent' }>
    expect(agent.status).toBe('stopped')
    expect(agent.blocks.map(b => b.kind)).toEqual(['text', 'notice', 'files'])
    expect(entries[2]).toMatchObject({ kind: 'compaction', tokensBefore: 1200 })
    expect(entries[3]).toMatchObject({ kind: 'slash', command: '/skills' })
  })
})

describe('applyStream', () => {
  const run = (events: StreamEvent[]) => events.reduce(applyStream, beginRun([], 'hello', 1) as readonly Entry[])

  it('shows automatic compaction immediately and continues streaming without duplicate markers', () => {
    const frame = parseSseFrame('data: {"type":"session/compaction","id":"checkpoint-1","summary":"Earlier work","tokensBefore":12000}')
    if (!frame) throw new Error('Missing compaction frame')
    const initial = beginRun([], 'Continue', 1)
    const compacted = applyStream(initial, frame)
    expect(compacted.map(entry => entry.kind)).toEqual(['user', 'compaction', 'agent'])
    expect(compacted[1]).toEqual({ kind: 'compaction', id: 'checkpoint-1', summary: 'Earlier work', tokensBefore: 12000 })
    expect(applyStream(compacted, frame)).toBe(compacted)
    const streamed = applyStream(applyStream(compacted, { type: 'message_start', id: 'after' }), { type: 'message_delta', id: 'after', delta: 'Continuing' })
    expect(streamed.at(-1)).toMatchObject({ kind: 'agent', status: 'running', blocks: [{ text: 'Continuing' }] })
  })

  it('streams reasoning ahead of the answer and closes it when the answer begins', () => {
    const thinking = run([
      { type: 'message_start', id: 'm1' },
      { type: 'reasoning_delta', id: 'm1', delta: 'Add ' },
      { type: 'reasoning_delta', id: 'm1', delta: 'them.' },
    ])
    const live = thinking[1] as Extract<Entry, { kind: 'agent' }>
    expect(live.blocks.map(block => block.kind)).toEqual(['reasoning', 'text'])
    expect(live.blocks[0]).toMatchObject({ text: 'Add them.', streaming: true })

    const answered = ([
      { type: 'message_delta', id: 'm1', delta: '5' },
      { type: 'message_stop', id: 'm1', finishReason: 'stop' },
    ] satisfies StreamEvent[]).reduce(applyStream, thinking)
    const agent = answered[1] as Extract<Entry, { kind: 'agent' }>
    expect(agent.blocks[0]).toMatchObject({ kind: 'reasoning', text: 'Add them.', streaming: false, durationMs: expect.any(Number) })
    expect(agent.blocks[0]).not.toHaveProperty('startedAt')
    expect(agent.blocks[1]).toMatchObject({ kind: 'text', text: '5' })
  })

  it('streams text deltas into a single block and settles it on stop', () => {
    const entries = run([
      { type: 'message_start', id: 'm1' },
      { type: 'message_delta', id: 'm1', delta: 'Hel' },
      { type: 'message_delta', id: 'm1', delta: 'lo' },
      { type: 'message_stop', id: 'm1', finishReason: 'stop' },
      { type: 'done' },
    ])
    const agent = entries[1] as Extract<Entry, { kind: 'agent' }>
    expect(agent.status).toBe('done')
    expect(agent.blocks).toEqual([{ kind: 'text', id: 'live-m1', text: 'Hello', streaming: false }])
  })

  it('drops empty text blocks from tool-only model responses', () => {
    const entries = run([
      { type: 'message_start', id: 'm1' },
      { type: 'message_stop', id: 'm1', finishReason: 'tool_calls' },
      { type: 'tool/start', index: 0, call: { id: 'c1', name: 'shell', arguments: { command: 'ls' } } },
      { type: 'tool/end', index: 0, call: { id: 'c1', name: 'shell', arguments: { command: 'ls' } }, result: { callId: 'c1', name: 'shell', ok: false, error: { message: 'denied' } } },
    ])
    const agent = entries[1] as Extract<Entry, { kind: 'agent' }>
    expect(agent.blocks).toHaveLength(1)
    expect(agent.blocks[0]).toMatchObject({ kind: 'tool', tool: { status: 'error', error: 'denied' } })
  })

  it('surfaces stream errors on the running turn', () => {
    const entries = run([{ type: 'error', message: 'API key is not configured' }])
    const agent = entries[1] as Extract<Entry, { kind: 'agent' }>
    expect(agent.status).toBe('error')
    expect(agent.blocks[0]).toMatchObject({ kind: 'notice', tone: 'error', text: 'API key is not configured' })
  })

  it('returns the same array for events it does not care about', () => {
    const start = beginRun([], 'x', 1)
    expect(applyStream(start, { type: 'assistant/stream' })).toBe(start)
  })
})

describe('parseSseFrame', () => {
  it('uses the event line as the type', () => {
    expect(parseSseFrame('event: done\ndata: {"type":"done"}')).toEqual({ type: 'done' })
    expect(parseSseFrame('event: tool/start\ndata: {"index":0}')).toEqual({ type: 'tool/start', index: 0 })
  })

  it('ignores comments and malformed data', () => {
    expect(parseSseFrame(': keepalive')).toBeUndefined()
    expect(parseSseFrame('data: {oops')).toBeUndefined()
  })
})

describe('tool presentation', () => {
  it('summarizes common tools with a verb and target', () => {
    expect(presentTool({ callId: '1', name: 'shell', args: { command: 'pnpm test\nmore' }, status: 'running' }))
      .toEqual({ family: 'shell', verb: 'Running', target: 'pnpm test', fullTarget: 'pnpm test\nmore' })
    expect(presentTool({ callId: '2', name: 'custom_thing', args: { path: 'x' }, status: 'ok' }))
      .toEqual({ family: 'other', verb: 'Custom thing', target: 'x' })
  })

  it('keeps the whole of a long command for hover while the row shows one short line', () => {
    const command = `Get-ChildItem -Recurse ${'-Filter README.md '.repeat(12)}`
    const shown = presentTool({ callId: '3', name: 'shell', args: { command }, status: 'running' })
    expect(shown.target).toHaveLength(140)
    expect(shown.target?.endsWith('…')).toBe(true)
    expect(shown.fullTarget).toBe(command.trim())
  })

  it('pulls stdout and stderr out of shell results', () => {
    expect(readableOutput({ stdout: 'ok\n', stderr: 'warn\n', exitCode: 1 }).text).toBe('ok\nwarn\nexit code 1')
    expect(readableOutput('{"a":1}')).toEqual({ text: '{\n  "a": 1\n}', language: 'json' })
    expect(readableOutput({ path: 'a.ts', bytes: 3, content: 'abc', truncated: false }).text).toBe('abc')
    expect(readableOutput([{ name: 'src', path: 'src', type: 'directory' }, { name: 'a.ts', path: 'src/a.ts', type: 'file' }]).text)
      .toBe('▸ src/\n  src/a.ts')
  })
})


it('renders nested PTC stream calls immediately and preserves prior immutable snapshots', () => {
  const initial = applyStream(beginRun([], 'Run tests'), { type: 'tool/start', index: 0, call: { id: 'outer', name: 'run_code', arguments: { code: 'await tools.shell({})' } } })
  const started = applyStream(initial, { type: 'ptc/dispatch', payload: { kind: 'ptc/dispatch-start', parentCallId: 'outer', callId: 'child', name: 'shell', input: { command: 'cargo test' } } })
  const finished = applyStream(started, { type: 'ptc/dispatch', payload: { kind: 'ptc/dispatch', parentCallId: 'outer', callId: 'child', name: 'shell', ok: true, result: { output: 'passed', durationMs: 12 } } })
  const original = initial.at(-1)
  if (original?.kind !== 'agent' || original.blocks[0]?.kind !== 'tool') throw new Error('Missing outer call')
  expect(original.blocks[0].tool.children).toBeUndefined()
  expect(started.at(-1)).toMatchObject({ blocks: [{ tool: { children: [{ name: 'shell', status: 'running' }] } }] })
  expect(finished.at(-1)).toMatchObject({ blocks: [{ tool: { children: [{ name: 'shell', status: 'ok', output: 'passed', durationMs: 12 }] } }] })
})

describe('image attachments', () => {
  const image = { type: 'image' as const, mediaType: 'image/png' as const, data: 'aW1n' }

  it('shows user images, including an image-only message, and tool screenshots', () => {
    const entries = fromEvents([
      ev('user/message', { content: '', attachments: [image] }),
      ev('turn/start', { turn: 1 }),
      ev('tool/call', { id: 'shot', name: 'browser_screenshot', arguments: {} }),
      ev('tool/result', { id: 'shot-result', toolCallId: 'shot', name: 'browser_screenshot', ok: true, output: 'captured', attachments: [image] }),
    ])
    expect(entries[0]).toMatchObject({ kind: 'user', text: '', images: [image] })
    const agent = entries.find(item => item.kind === 'agent')
    if (!agent || agent.kind !== 'agent') throw new Error('Missing agent')
    expect(agent.blocks[0]).toMatchObject({ kind: 'tool', tool: { images: [image], status: 'ok' } })
  })

  it('keeps images on the optimistic user entry and live tool results', () => {
    const started = beginRun([], 'look', 1, [image])
    expect(started[0]).toMatchObject({ kind: 'user', text: 'look', images: [image] })
    const running = applyStream(started, { type: 'tool/start', index: 0, call: { id: 'c', name: 'browser_screenshot', arguments: {} } } as StreamEvent)
    const settled = applyStream(running, {
      type: 'tool/end', index: 0, call: { id: 'c', name: 'browser_screenshot', arguments: {} },
      result: { callId: 'c', name: 'browser_screenshot', ok: true, output: 'ok', attachments: [image] },
    })
    const agent = settled.at(-1)
    if (!agent || agent.kind !== 'agent') throw new Error('Missing agent')
    expect(agent.blocks[0]).toMatchObject({ kind: 'tool', tool: { images: [image] } })
  })
})

describe('recovered runs', () => {
  it('shows the recovery input as a notice, not as a user message', () => {
    const entries = fromEvents([
      { id: 's', seq: 1, ts: 1, type: 'turn/start', payload: { turn: 2 } },
      { id: 'r', seq: 2, ts: 2, type: 'user/message', payload: { content: 'The previous run was interrupted…', name: 'plugin:recover' } },
    ])
    expect(entries.some(entry => entry.kind === 'user')).toBe(false)
    const agent = entries.find(entry => entry.kind === 'agent')
    expect(agent?.kind === 'agent' && agent.blocks).toEqual([
      expect.objectContaining({ kind: 'notice', text: 'Continued the run that stopped when the app closed' }),
    ])
  })
})

describe('settings changes', () => {
  it('shows a change made mid-turn inside that turn, and one made between turns as its own line', () => {
    const entries = fromEvents([
      // Settings chosen before the first turn are where the Session started.
      ev('meta/patch', { fields: ['model', 'reasoningEffort'], model: 'fast', reasoningEffort: 'low' }),
      ev('permission/mode', { mode: 'workspace-write' }),
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'go' }),
      ev('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'grep', arguments: {} }] }),
      ev('meta/patch', { fields: ['reasoningEffort'], reasoningEffort: 'high' }, 'effort'),
      ev('assistant/message', { content: 'done' }),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
      ev('meta', { kind: 'approval/mode', mode: 'auto' }, 'approvals'),
      ev('meta/patch', { fields: ['model'], model: 'deep' }, 'model'),
      ev('permission/mode', { mode: 'bypass' }, 'permission'),
      ev('meta/patch', { fields: ['title'] }),
    ], { modelName: id => id === 'deep' ? 'Deep Model' : id })
    expect(entries.map(entry => entry.kind)).toEqual(['user', 'agent', 'setting'])
    expect(entries[1]?.kind === 'agent' && entries[1].blocks.find(block => block.kind === 'setting'))
      .toEqual({ kind: 'setting', id: 'effort', text: 'Effort set to high · applies from the next step' })
    // One change of several settings is one line.
    expect(entries[2]).toEqual({ kind: 'setting', id: 'approvals', text: 'Model set to Deep Model, permissions set to full access, approvals set to auto review' })
  })

  it('keeps a mid-turn change beside the answer once the turn is done', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'go' }),
      ev('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'grep', arguments: {} }] }),
      ev('tool/result', { id: 'r1', toolCallId: 'c1', name: 'grep', ok: true, output: 'x' }),
      ev('permission/mode', { mode: 'workspace-write' }),
      ev('assistant/message', { content: 'answer' }, 'answer'),
      ev('turn/end', { turn: 1, finishReason: 'stop', reason: { kind: 'completed' } }),
      ev('meta', { kind: 'run/summary', turn: 1, summary: 'answer', sourceMessageId: 'answer' }),
    ])
    const agent = entries[1]
    expect(agent?.kind).toBe('agent')
    if (agent?.kind !== 'agent') return
    const { process, visible } = presentRun(agent)
    // The steps fold away; the settings line stays with the answer.
    expect(process.map(block => block.kind)).toEqual(['tool'])
    expect(visible.map(block => block.kind)).toEqual(['setting', 'text'])
  })

  it('names every changed setting in one line, and nothing when nothing changed', () => {
    expect(settingChangeText({})).toBeUndefined()
    expect(settingChangeText({ model: 'deep', reasoningEffort: 'medium', permission: 'read-only', approvalMode: 'manual' }))
      .toBe('Model set to deep, effort set to medium, permissions set to read only, approvals set to ask me')
  })

  it('adds a live change to the running turn and an idle one as a line', () => {
    const running = fromEvents([ev('turn/start', { turn: 1 }), ev('user/message', { content: 'go' }), ev('assistant/message', { content: 'working' })])
    const live = noteSettingChange(running, 'n1', 'Effort set to high', true)
    expect(live).toHaveLength(running.length)
    expect(live.at(-1)?.kind === 'agent' && live.at(-1)).toMatchObject({ blocks: [{ kind: 'text' }, { kind: 'setting', text: 'Effort set to high · applies from the next step' }] })
    expect(noteSettingChange(running, 'n2', 'Effort set to high', false).at(-1)).toEqual({ kind: 'setting', id: 'n2', text: 'Effort set to high' })
  })
})

describe('keepUnchanged', () => {
  it('keeps the objects of entries a reload rebuilt unchanged, so they do not re-render', () => {
    const events = [
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'one' }),
      ev('assistant/message', { content: 'first', toolCalls: [{ id: 'k1', name: 'shell', arguments: { command: 'ls' } }] }),
      ev('tool/result', { id: 'r1', toolCallId: 'k1', name: 'shell', ok: true, output: 'a\nb' }),
      ev('turn/end', { turn: 1, finishReason: 'stop' }),
      ev('turn/start', { turn: 2 }),
      ev('user/message', { content: 'two' }),
      ev('assistant/message', { content: 'second' }),
    ]
    const before = fromEvents(events)
    expect(keepUnchanged(before, fromEvents(events))).toBe(before)

    const after = fromEvents([...events, ev('turn/end', { turn: 2, finishReason: 'stop' })])
    const merged = keepUnchanged(before, after)
    expect(merged).not.toBe(before)
    expect(merged.slice(0, 3)).toEqual(before.slice(0, 3))
    merged.slice(0, 3).forEach((entry, index) => expect(entry).toBe(before[index]))
    expect(merged[3]).toBe(after[3])
  })
})

describe('noteSteer', () => {
  const call = { id: 'c1', name: 'shell', arguments: { command: 'sleep 5' } }
  const running = (): readonly Entry[] => applyStream(beginRun([], 'go', 1), { type: 'tool/start', index: 0, call })

  it('shows the steered message in the running turn and keeps streaming below it', () => {
    const steered = noteSteer(running(), 'also check the docs', 10)
    expect(steered.map(entry => entry.kind)).toEqual(['user', 'agent', 'user', 'agent'])
    expect(steered[2]).toMatchObject({ kind: 'user', text: 'also check the docs', local: true, steered: true, pending: true })
    expect(steered[3]).toMatchObject({ kind: 'agent', status: 'running', blocks: [] })

    // The tool that was running above the bubble still finishes in place.
    let next = applyStream(steered, { type: 'tool/end', index: 0, call, result: { callId: 'c1', name: 'shell', ok: true, output: 'done' } })
    const above = next[1]
    expect(above?.kind === 'agent' && above.blocks[0]?.kind === 'tool' && above.blocks[0].tool.status).toBe('ok')

    // The tool finishing does not mean the agent read it; its next step starting does.
    expect(next[2]).toMatchObject({ pending: true })
    next = applyStream(next, { type: 'message_start', id: 'm2' })
    expect(next[2]).not.toHaveProperty('pending')
    expect(next[2]).toMatchObject({ steered: true })
    next = applyStream(next, { type: 'message_delta', id: 'm2', delta: 'Reading the docs too.' })
    const below = next[3]
    expect(below?.kind === 'agent' && below.blocks[0]).toMatchObject({ kind: 'text', text: 'Reading the docs too.' })
  })

  it('adds a plain bubble when no turn is streaming here', () => {
    expect(noteSteer([], 'hello', 5)).toEqual([{ kind: 'user', id: 'local-steer-5', text: 'hello', local: true, steered: true, pending: true }])
  })

  it('keeps a steer the history has not recorded yet across a reload', () => {
    const steered = noteSteer(running(), 'also check the docs', 10)
    const reloaded: Entry[] = [{ kind: 'user', id: 'u1', text: 'go' }, { kind: 'agent', id: 'a1', blocks: [], status: 'running' }]
    expect(keepPendingSteers(steered, reloaded).at(-1)).toMatchObject({ kind: 'user', text: 'also check the docs' })
    const read: Entry[] = [...reloaded, { kind: 'user', id: 'u2', text: 'also check the docs' }]
    expect(keepPendingSteers(steered, read)).toBe(read)
  })
})

describe('steered messages in the history', () => {
  it('marks a message read in the middle of a turn as steered in', () => {
    const entries = fromEvents([
      ev('turn/start', { turn: 1 }),
      ev('user/message', { content: 'go' }),
      ev('assistant/message', { content: 'Working.' }),
      ev('user/message', { content: 'also the docs' }),
      ev('assistant/message', { content: 'Done.' }),
      ev('turn/end', { turn: 1 }),
    ])
    const users = entries.filter(entry => entry.kind === 'user')
    expect(users[0]).not.toHaveProperty('steered')
    expect(users[1]).toMatchObject({ text: 'also the docs', steered: true })
  })
})
