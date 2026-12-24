// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Block, Entry, ToolView } from '../lib/timeline'
import type { StreamEvent } from '../lib/types'
import { applyStream, beginRun } from '../lib/timeline'
import { Timeline } from './Timeline'
import { LinkContext } from '../lib/links'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it('opens file and website references in ordinary user messages', () => {
  const openPath = vi.fn()
  const entries: Entry[] = [{ kind: 'user', id: 'user', text: 'Check docs/brief.md and https://example.com.' }]
  const view = render(createElement(LinkContext.Provider, { value: { workspace: '/repo', openPath } },
    createElement(Timeline, { entries, running: false, actions: {} })))
  fireEvent.click(view.getByRole('link', { name: 'docs/brief.md' }))
  expect(openPath).toHaveBeenCalledWith('docs/brief.md')
  expect(view.getByRole('link', { name: 'https://example.com' }).getAttribute('target')).toBe('_blank')
})

it('shows files sent with a message as chips that open in the Workbench', () => {
  const openPath = vi.fn()
  const entries: Entry[] = [{ kind: 'user', id: 'user', text: '[Attached file: .tnega/uploads/brief.docx]\n[Attached file: .tnega/uploads/notes.md]\n\nSummarise these.' }]
  const view = render(createElement(LinkContext.Provider, { value: { workspace: '/repo', openPath } },
    createElement(Timeline, { entries, running: false, actions: {} })))
  expect(view.getByText('Summarise these.')).toBeTruthy()
  expect(view.queryByText(/Attached file/)).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'Open brief.docx' }))
  expect(openPath).toHaveBeenCalledWith('.tnega/uploads/brief.docx')
  expect(view.getByRole('button', { name: 'Open notes.md' })).toBeTruthy()
})

it('displays a live compaction message with an expandable summary while the Agent Run continues', () => {
  const entries = applyStream(beginRun([], 'Continue', 1), {
    type: 'session/compaction', id: 'checkpoint', summary: 'The earlier investigation is complete.', tokensBefore: 12000,
  })
  const view = render(createElement(Timeline, { entries, running: true, actions: {} }))
  const marker = view.getByRole('button', { name: 'Context compacted · 12k tokens summarized' })
  expect(view.queryByText('The earlier investigation is complete.')).toBeNull()
  fireEvent.click(marker)
  expect(view.getByText('The earlier investigation is complete.')).toBeTruthy()
  expect(view.container.querySelector('.tool-group.process')).toBeNull()
})

const completed: Entry = {
  kind: 'agent', id: 'agent-1', turn: 1, status: 'done',
  summary: { text: 'Finished the work.', sourceMessageId: 'answer' },
  blocks: [
    { kind: 'text', id: 'process', text: 'Investigating the problem.' },
    { kind: 'text', id: 'answer', text: 'Finished the work.' },
    { kind: 'notice', id: 'notice', tone: 'warn', text: 'A retry was required.' },
    { kind: 'files', id: 'files', files: [{ path: 'src/main.ts', additions: 2 }] },
  ],
}

it('shows final reply and files by default and reveals completed process on demand', () => {
  const view = render(createElement(Timeline, { entries: [completed], running: false, actions: {} }))
  expect(view.getByText('Finished the work.')).toBeTruthy()
  expect(view.getByText('main.ts')).toBeTruthy()
  expect(view.getByText('A retry was required.')).toBeTruthy()
  expect(view.queryByText('Investigating the problem.')).toBeNull()
  const toggle = view.getByRole('button', { name: 'Show details' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(view.getByText('Investigating the problem.')).toBeTruthy()
})

it('keeps the narration in view while the turn runs and folds it once the turn ends', () => {
  const view = render(createElement(Timeline, { entries: [completed], running: true, actions: {} }))
  expect(view.getByText('Investigating the problem.')).toBeTruthy()
  expect(view.getByText('A retry was required.')).toBeTruthy()
  expect(view.queryByRole('button', { name: /Show details|^Working/ })).toBeNull()
  view.rerender(createElement(Timeline, { entries: [completed], running: false, actions: {} }))
  expect(view.queryByText('Investigating the problem.')).toBeNull()
  expect(view.getByRole('button', { name: 'Show details' }).getAttribute('aria-expanded')).toBe('false')
})

it('reveals PTC child tools and their errors inside the outer tool details', () => {
  const entry: Entry = { kind: 'agent', id: 'ptc', status: 'done', blocks: [{
    kind: 'tool', id: 'outer', tool: {
      callId: 'outer', name: 'run_code', args: { code: 'await tools.shell({command:"cargo test"})' }, status: 'error',
      children: [{ callId: 'child', name: 'shell', args: { command: 'cargo test' }, status: 'error', error: 'Tests failed' }],
    },
  }] }
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: {} }))
  // An ordinary failure is the agent's to handle: it folds with the rest of the process.
  expect(view.queryByText('· 1 tool call')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: /^Used a tool/ }))
  expect(view.getByText('· 1 tool call')).toBeTruthy()
  expect(view.queryByText('Tests failed')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: /CodeMode/ }))
  fireEvent.click(view.getByRole('button', { name: /Ran.*cargo test/ }))
  expect(view.getByText('Tests failed')).toBeTruthy()
  expect(view.getByText('Returned to the agent')).toBeTruthy()
  expect(view.container.querySelectorAll('.ptc-tool-children .tool-row')).toHaveLength(1)
})

it('keeps model-facing tool errors quiet and flags only failures a person must act on', () => {
  const tool = (callId: string, extra: Partial<ToolView>): Block => ({
    kind: 'tool', id: callId, tool: { callId, name: 'http_get', args: { url: `https://example.com/${callId}` }, status: 'error', ...extra },
  })
  const entry: Entry = { kind: 'agent', id: 'errors', status: 'done', blocks: [
    tool('missing', { error: 'HTTP 404 Not Found', errorName: 'Error' }),
    tool('denied', { error: 'network access is not allowed', errorName: 'ToolAuthorizationError' }),
  ] }
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: {} }))
  // The failure a person must act on stays in view; the agent's own error folds away.
  expect(view.getByRole('button', { name: /denied, Failed/ })).toBeTruthy()
  expect(view.queryByRole('button', { name: /missing, Returned an error to the agent/ })).toBeNull()
  fireEvent.click(view.getByRole('button', { name: /^Made a web request/ }))
  expect(view.getByRole('button', { name: /missing, Returned an error to the agent/ })).toBeTruthy()
  expect(view.container.querySelectorAll('.tool-row.status-error')).toHaveLength(1)
  expect(view.container.querySelectorAll('.tool-row.status-note')).toHaveLength(1)
})

it('shows the steps the turn takes now under one open Working line, and folds them once it answers', () => {
  const block = (callId: string, status: ToolView['status']): Block => ({
    kind: 'tool', id: callId, tool: { callId, name: 'read_file', args: { path: `${callId}.ts` }, status },
  })
  const say: Block = { kind: 'text', id: 'say', text: 'Reading the sources first.' }
  const live: Entry = { kind: 'agent', id: 'live', status: 'running', blocks: [say, block('a', 'ok'), block('b', 'ok')] }
  const view = render(createElement(Timeline, { entries: [live], running: true, actions: {} }))
  expect(view.getByText('Reading the sources first.')).toBeTruthy()
  expect(view.getByRole('button', { name: /^Working/ }).getAttribute('aria-expanded')).toBe('true')
  expect(view.getByRole('button', { name: 'Read a.ts' })).toBeTruthy()
  view.rerender(createElement(Timeline, { entries: [{ ...live, blocks: [...live.blocks, block('c', 'running')] }], running: true, actions: {} }))
  expect(view.getByRole('button', { name: 'Reading c.ts, Running' })).toBeTruthy()
  expect(view.container.querySelectorAll('.tool-row')).toHaveLength(3)
  fireEvent.click(view.getByRole('button', { name: /^Working/ }))
  expect(view.container.querySelectorAll('.tool-row')).toHaveLength(0)
  const answer: Block = { kind: 'text', id: 'answer', text: 'All three files agree.' }
  view.rerender(createElement(Timeline, { entries: [{ ...live, status: 'done', blocks: [...live.blocks, block('c', 'ok'), answer] }], running: false, actions: {} }))
  expect(view.getByRole('button', { name: 'Read 3 files' }).getAttribute('aria-expanded')).toBe('false')
  expect(view.queryByText('Reading the sources first.')).toBeNull()
  expect(view.getByText('All three files agree.')).toBeTruthy()
})

it('folds thoughts and tool calls between two replies into one quiet line', () => {
  const read = (callId: string): Block => ({
    kind: 'tool', id: callId, tool: { callId, name: 'read_file', args: { path: `${callId}.ts` }, status: 'ok', durationMs: 1500 },
  })
  const thought: Block = { kind: 'reasoning', id: 'why', text: 'The second file decides it.', durationMs: 2000 }
  const live: Entry = { kind: 'agent', id: 'live', status: 'running', blocks: [
    { kind: 'text', id: 'say', text: 'Reading the sources first.' },
    read('a'), thought, read('b'),
    { kind: 'text', id: 'more', text: 'Both read.' },
    { kind: 'reasoning', id: 'now', text: 'Weighing it up.', streaming: true },
  ] }
  const view = render(createElement(Timeline, { entries: [live], running: true, actions: {} }))
  // One line for the run, in the same row style a thought uses; nothing else in between.
  const run = view.getByRole('button', { name: 'Read 2 files' })
  expect(view.queryByRole('button', { name: /^Thought/ })).toBeNull()
  expect(run.textContent).toContain('5.0s')
  // The thought being written stays on its own line so it can be read as it streams.
  expect(view.getByRole('button', { name: 'Thinking' }).getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(run)
  expect(view.getByRole('button', { name: 'Thought for 2.0s' })).toBeTruthy()
  expect(view.container.querySelectorAll('.tool-group-list .tool-row')).toHaveLength(2)
})

it('folds each run of steps again inside an opened process, and lists a single run', () => {
  const read = (callId: string): Block => ({
    kind: 'tool', id: callId, tool: { callId, name: 'read_file', args: { path: `${callId}.ts` }, status: 'ok', durationMs: 1000 },
  })
  const shell: Block = { kind: 'tool', id: 'sh', tool: { callId: 'sh', name: 'shell', args: { command: 'pnpm test' }, status: 'ok', durationMs: 4000 } }
  const thought: Block = { kind: 'reasoning', id: 'why', text: 'Check the tests next.', durationMs: 1000 }
  const answer: Block = { kind: 'text', id: 'answer', text: 'All good.' }
  const done = (blocks: Block[]): Entry => ({
    kind: 'agent', id: 'turn', turn: 1, status: 'done', summary: { text: 'All good.', sourceMessageId: 'answer' }, blocks: [...blocks, answer],
  })
  const view = render(createElement(Timeline, { entries: [done([
    { kind: 'text', id: 'say', text: 'Reading the sources first.' },
    read('a'), thought, read('b'), shell,
    { kind: 'text', id: 'more', text: 'Now the docs.' },
    read('c'),
  ])], running: false, actions: {} }))
  fireEvent.click(view.getByRole('button', { name: 'Worked for 8s · read 3 files, ran a command' }))
  // Narration stays as written; the run between it folds to one line, not one row per step.
  expect(view.getByText('Reading the sources first.')).toBeTruthy()
  expect(view.getByText('Now the docs.')).toBeTruthy()
  const run = view.getByRole('button', { name: 'Read 2 files, ran a command' })
  expect(run.getAttribute('aria-expanded')).toBe('false')
  expect(view.queryByRole('button', { name: /^Thought/ })).toBeNull()
  expect(view.getByRole('button', { name: 'Read c.ts' })).toBeTruthy()
  fireEvent.click(run)
  expect(view.getByRole('button', { name: 'Thought for 1.0s' })).toBeTruthy()
  expect(view.getByRole('button', { name: 'Ran pnpm test' })).toBeTruthy()

  // A process that is one run is already behind one line: opening it shows the
  // thoughts, with the tool calls between two thoughts folded to one line.
  cleanup()
  const single = render(createElement(Timeline, { entries: [done([read('a'), read('b'), thought, read('c'), shell, thought, read('d')])], running: false, actions: {} }))
  fireEvent.click(single.getByRole('button', { name: 'Worked for 10s · read 4 files, ran a command' }))
  expect(single.getAllByRole('button', { name: 'Thought for 1.0s' })).toHaveLength(2)
  expect(single.getByRole('button', { name: 'Read 2 files' }).getAttribute('aria-expanded')).toBe('false')
  expect(single.getByRole('button', { name: 'Read a file, ran a command' })).toBeTruthy()
  expect(single.getByRole('button', { name: 'Read d.ts' })).toBeTruthy()
  expect(single.container.querySelectorAll('.tool-row')).toHaveLength(1)

  // Only tool calls and no thought: opening lists them, rather than one more fold.
  cleanup()
  const tools = render(createElement(Timeline, { entries: [done([read('a'), read('b')])], running: false, actions: {} }))
  fireEvent.click(tools.getByRole('button', { name: 'Worked for 2s · read 2 files' }))
  expect(tools.container.querySelectorAll('.tool-row')).toHaveLength(2)
})

it('opens running CodeMode scripts and child tool progress without showing escaped JSON', () => {
  const code = 'const result = await tools.read_file({path: "README.md"});\ntext(result);'
  const entry: Entry = { kind: 'agent', id: 'ptc-live', status: 'running', blocks: [{
    kind: 'tool', id: 'outer', tool: {
      callId: 'outer', name: 'run_code', args: { code }, status: 'running',
      children: [
        { callId: 'read', name: 'read_file', args: { path: 'README.md' }, status: 'ok' },
        { callId: 'search', name: 'grep', args: { pattern: 'TODO' }, status: 'running' },
      ],
    },
  }] }
  const view = render(createElement(Timeline, { entries: [entry], running: true, actions: {} }))
  expect(view.getByRole('button', { name: /^CodeMode/ }).getAttribute('aria-expanded')).toBe('true')
  expect(view.container.querySelector('.code-block pre code')?.textContent).toBe(code)
  expect(view.getByText('javascript')).toBeTruthy()
  expect(view.container.querySelector('.code-token-keyword')?.textContent).toBe('const')
  expect(view.getByText('· 2 tool calls · 1 running')).toBeTruthy()
  expect(view.getByRole('button', { name: /Read README.md/ })).toBeTruthy()
  expect(view.getByRole('button', { name: /Searching TODO/ })).toBeTruthy()
})

it('renders text emissions as separate readable blocks and a returned value separately', () => {
  const entry: Entry = { kind: 'agent', id: 'ptc-output', status: 'done', blocks: [{
    kind: 'tool', id: 'outer', tool: {
      callId: 'outer', name: 'run_code', args: { code: 'text("one");\nreturn 42;' }, status: 'ok',
      output: { ok: true, output: ['first line\nsecond line', '<script>literal text</script>'], value: 42 },
    },
  }] }
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: {} }))
  fireEvent.click(view.getByRole('button', { name: /^Used a tool/ }))
  fireEvent.click(view.getByRole('button', { name: /CodeMode/ }))
  expect([...view.container.querySelectorAll('.ptc-output-block')].map(block => block.textContent)).toEqual(['first line\nsecond line', '<script>literal text</script>'])
  expect(view.getByText('Return value')).toBeTruthy()
  expect(view.getByText('42', { selector: 'pre.tool-output' })).toBeTruthy()
  expect(view.container.querySelector('script')).toBeNull()
})

it('shows office files a finished turn produced and opens them on click', () => {
  const entry: Entry = {
    kind: 'agent', id: 'agent-office', turn: 1, status: 'done',
    summary: { text: 'Saved the workbook.', sourceMessageId: 'answer' },
    blocks: [
      { kind: 'tool', id: 't1', tool: { callId: 't1', name: 'office_create', args: { path: 'out/sales.xlsx' }, status: 'ok', output: { path: 'out/sales.xlsx', kind: 'xlsx' } } },
      { kind: 'text', id: 'answer', text: 'Saved the workbook.' },
    ],
  }
  const opened: string[] = []
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: { onOpenFile: path => opened.push(path) } }))
  fireEvent.click(view.getByRole('button', { name: /sales\.xlsx/ }))
  expect(opened).toEqual(['out/sales.xlsx'])

  cleanup()
  const live = render(createElement(Timeline, { entries: [entry], running: true, actions: {} }))
  expect(live.queryByTitle('Preview out/sales.xlsx')).toBeNull()
})

it('offers a visible fork from each finished reply, keyed to its assistant message', () => {
  const onFork = vi.fn()
  const reply = (id: string, forkId: string): Entry => ({ kind: 'agent', id, status: 'done', forkId, blocks: [{ kind: 'text', id: forkId, text: `reply ${id}` }] })
  const view = render(createElement(Timeline, { entries: [reply('one', 'm1'), reply('two', 'm2')], running: false, actions: { onFork } }))
  const forks = view.getAllByRole('button', { name: 'Fork from here' })
  expect(forks).toHaveLength(2)
  expect(view.container.querySelectorAll('.agent-turn.is-latest')).toHaveLength(1)
  fireEvent.click(forks[0]!)
  expect(onFork).toHaveBeenCalledWith('m1')
})

it('streams the thought while the model reasons and folds it once the answer starts', () => {
  const events: StreamEvent[] = [
    { type: 'message_start', id: 'm1' },
    { type: 'reasoning_delta', id: 'm1', delta: 'Weighing the two options.' },
  ]
  const thinking = events.reduce(applyStream, beginRun([], 'Which one?', 1))
  const view = render(createElement(Timeline, { entries: thinking, running: true, actions: {} }))
  const head = view.getByRole('button', { name: 'Thinking' })
  expect(head.getAttribute('aria-expanded')).toBe('true')
  expect(view.getByText('Weighing the two options.')).toBeTruthy()

  const answered = applyStream(thinking, { type: 'message_delta', id: 'm1', delta: 'Take the first.' })
  view.rerender(createElement(Timeline, { entries: answered, running: true, actions: {} }))
  const folded = view.getByRole('button', { name: /^Thought/ })
  expect(folded.getAttribute('aria-expanded')).toBe('false')
  expect(view.queryByText('Weighing the two options.')).toBeNull()
  fireEvent.click(folded)
  expect(view.getByText('Weighing the two options.')).toBeTruthy()
})

it('labels a finished thought with how long it took', () => {
  const entry: Entry = {
    kind: 'agent', id: 'agent-t', turn: 1, status: 'done',
    summary: { text: 'Take the first.', sourceMessageId: 'answer' },
    blocks: [
      { kind: 'reasoning', id: 'reasoning-answer', text: 'Weighing the two options.', durationMs: 8000 },
      { kind: 'text', id: 'answer', text: 'Take the first.' },
    ],
  }
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: {} }))
  expect(view.getByRole('button', { name: 'Thought for 8.0s' }).getAttribute('aria-expanded')).toBe('false')
  expect(view.container.querySelector('.tool-group.process')).toBeNull()
})
it('folds an entire streaming turn into one line when the reader hides the process', () => {
  const block = (callId: string, status: ToolView['status']): Block => ({
    kind: 'tool', id: callId, tool: { callId, name: 'read_file', args: { path: `${callId}.ts` }, status },
  })
  const say: Block = { kind: 'text', id: 'say', text: 'Reading the sources first.' }
  const live: Entry = { kind: 'agent', id: 'live', status: 'running', blocks: [say, block('a', 'running')] }
  const view = render(createElement(Timeline, { entries: [live], running: true, actions: {}, processView: 'answer' }))
  expect(view.queryByText('Reading the sources first.')).toBeNull()
  expect(view.container.querySelectorAll('.tool-row')).toHaveLength(0)
  const head = view.getByRole('button', { name: /^Working/ })
  expect(head.getAttribute('aria-expanded')).toBe('false')
  // The line still opens on demand, so the hidden process is one click away.
  fireEvent.click(head)
  expect(view.getByText('Reading the sources first.')).toBeTruthy()
  // Only the live feed is quiet: a finished turn keeps its answer in view.
  view.rerender(createElement(Timeline, { entries: [completed], running: false, actions: {}, processView: 'answer' }))
  expect(view.getByText('Finished the work.')).toBeTruthy()
})

it('writes failures on the step line instead of a badge, with one mark for the group', () => {
  const tool = (callId: string, extra: Partial<ToolView>): Block => ({
    kind: 'tool', id: callId, tool: { callId, name: 'write_file', args: { path: `${callId}.sh` }, status: 'ok', durationMs: 400, ...extra },
  })
  const denied = { status: 'error' as const, error: 'write_file requires human approval in read-only mode', errorName: 'ToolAuthorizationError' }
  const entry: Entry = { kind: 'agent', id: 'failed-steps', status: 'done', blocks: [
    tool('a', denied),
    tool('b', denied),
    tool('c', {}),
    { kind: 'text', id: 'answer', text: 'Both writes were refused.' },
  ] }
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: {} }))
  expect(view.container.querySelector('.pill')).toBeNull()
  const line = view.container.querySelector('.step-failed')
  expect(line?.textContent).toBe('· 2 of 2 failed')
  const head = line?.closest('button')
  // The line says it failed in words; no mark leads it (app.md).
  expect(head?.querySelector('.pen-mark')).toBeNull()
  fireEvent.click(head!)
  // Opened, each failed row says why at its right edge; opening the row shows the whole error instead.
  const reasons = [...view.container.querySelectorAll('.tool-reason')].map(node => node.textContent)
  expect(reasons).toEqual(['· write_file requires human approval in read-only mode', '· write_file requires human approval in read-only mode'])
  fireEvent.click(view.getAllByRole('button', { name: /a\.sh, Failed/ })[0]!)
  expect(view.container.querySelectorAll('.tool-reason')).toHaveLength(1)
  expect(view.container.querySelector('.tool-row.open .tool-output.error')?.textContent).toContain('human approval')
})

it('keeps turn actions as round buttons with names, and fork as a worded pill', () => {
  const onFork = vi.fn()
  const entry: Entry = { kind: 'agent', id: 'answered', status: 'done', forkId: 'm1', blocks: [{ kind: 'text', id: 't', text: 'Done.' }] }
  const view = render(createElement(Timeline, { entries: [entry], running: false, actions: { onFork } }))
  expect(view.getByRole('button', { name: 'Copy response' }).className).toContain('turn-action')
  fireEvent.click(view.getByRole('button', { name: 'Fork from here' }))
  expect(onFork).toHaveBeenCalledWith('m1')
})

it('holds back half-written Markdown while a reply streams, and shows no Working line under it', () => {
  const entries: Entry[] = [{
    kind: 'agent', id: 'agent-live', turn: 1, status: 'running',
    blocks: [{ kind: 'text', id: 'answer', text: 'Umbrellas shed rain.\n\n**How they', streaming: true }],
  }]
  const view = render(createElement(Timeline, { entries, running: true, actions: {} }))
  const reply = view.container.querySelector('.streaming')
  expect(reply?.textContent).toContain('How they')
  expect(reply?.textContent).not.toContain('**')
  expect(view.queryByText('Working')).toBeNull()
})

it('shows a miniature living cloud on waiting lines, rotates phrases after 3s, and adds elapsed time after 7s', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T12:00:00Z'))
  const start = Date.now()
  const empty: Entry[] = [{ kind: 'agent', id: 'wait-initial', status: 'running', startedAt: start, blocks: [] }]
  const view = render(createElement(Timeline, { entries: empty, running: true, actions: {} }))

  const line = view.container.querySelector('.thinking.thinking-live.step-line')
  expect(line?.getAttribute('role')).toBe('status')
  expect(line?.querySelector('.thinking-phrase')?.textContent).toBe('Thinking')
  expect(line?.querySelector('.thinking-elapsed')).toBeNull()
  expect(line?.querySelector('.living-cloud-top')).toBeTruthy()
  expect(line?.querySelector('.living-cloud-base')?.getAttribute('stroke-width')).toBe('3.0')

  act(() => { vi.advanceTimersByTime(2000) })
  expect(line?.querySelector('.thinking-phrase')?.textContent).toBe('Thinking')
  expect(line?.querySelector('.thinking-elapsed')).toBeNull()

  act(() => { vi.advanceTimersByTime(1000) })
  expect(line?.querySelector('.thinking-phrase')?.textContent).toBe('Gathering thoughts')
  expect(line?.querySelector('.thinking-elapsed')).toBeNull()

  act(() => { vi.advanceTimersByTime(4000) })
  expect(line?.querySelector('.thinking-elapsed')?.textContent).toBe('· 7s')

  act(() => { vi.advanceTimersByTime(1000) })
  expect(line?.querySelector('.thinking-phrase')?.textContent).toBe('Weighing the details')
  expect(line?.querySelector('.thinking-elapsed')?.textContent).toBe('· 8s')

  cleanup()
  const withContent: Entry[] = [{
    kind: 'agent', id: 'wait-working', status: 'running', startedAt: Date.now(),
    blocks: [{ kind: 'reasoning', id: 'r1', text: 'Done thinking.', durationMs: 1000 }],
  }]
  const working = render(createElement(Timeline, { entries: withContent, running: true, actions: {} }))
  expect(working.container.querySelector('.thinking-phrase')?.textContent).toBe('Working')
  act(() => { vi.advanceTimersByTime(3000) })
  expect(working.container.querySelector('.thinking-phrase')?.textContent).toBe('Reading the results')
})

it('puffs the waiting cloud and advances the phrase without stealing focus', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T12:00:00Z'))
  const entries: Entry[] = [{ kind: 'agent', id: 'wait-puff', status: 'running', startedAt: Date.now(), blocks: [] }]
  const view = render(createElement(Timeline, { entries, running: true, actions: {} }))

  const button = view.getByRole('button', { name: 'Show next status phrase' })
  const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  button.dispatchEvent(mouseDown)
  expect(mouseDown.defaultPrevented).toBe(true)

  expect(view.container.querySelector('.thinking-phrase')?.textContent).toBe('Thinking')
  expect(view.container.querySelector('.living-cloud.is-puffed')).toBeNull()

  fireEvent.click(button)
  expect(view.container.querySelector('.thinking-phrase')?.textContent).toBe('Gathering thoughts')
  expect(view.container.querySelector('.living-cloud.is-puffed')).toBeTruthy()

  act(() => { vi.advanceTimersByTime(360) })
  expect(view.container.querySelector('.living-cloud.is-puffed')).toBeNull()

  fireEvent.click(button)
  expect(view.container.querySelector('.living-cloud.is-puffed')).toBeTruthy()
  expect(() => view.unmount()).not.toThrow()
  act(() => { vi.advanceTimersByTime(500) })
})

it('shows the active running step inline when a live WorkingHead is folded', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T12:00:00Z'))
  const start = Date.now()
  const live: Entry = {
    kind: 'agent', id: 'live-head', status: 'running', startedAt: start,
    blocks: [
      { kind: 'text', id: 'say', text: 'Checking files.' },
      { kind: 'tool', id: 't1', tool: { callId: 't1', name: 'read_file', args: { path: 'a.ts' }, status: 'running', startedAt: start } },
    ],
  }
  const view = render(createElement(Timeline, { entries: [live], running: true, actions: {} }))
  const head = view.getByRole('button', { name: /^Working/ })
  expect(head.querySelector('.living-cloud')).toBeTruthy()
  expect(head.querySelector('.working-current')).toBeNull()

  fireEvent.click(head)
  expect(head.getAttribute('aria-expanded')).toBe('false')
  expect(head.querySelector('.working-current')?.textContent).toBe('· Reading a.ts')
})

it('shows live elapsed time on streaming Thought and still running hint on slow tools', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-24T12:00:00Z'))
  const start = Date.now()
  const entry: Entry = {
    kind: 'agent', id: 'slow-live', status: 'running', startedAt: start,
    blocks: [
      { kind: 'reasoning', id: 'r-live', text: 'Analyzing carefully.', streaming: true },
      { kind: 'tool', id: 't-slow', tool: { callId: 't-slow', name: 'shell', args: { command: 'pnpm test' }, status: 'running', startedAt: start } },
    ],
  }
  const view = render(createElement(Timeline, { entries: [entry], running: true, actions: {} }))
  expect(view.container.querySelector('.thought-body.is-live')).toBeTruthy()
  expect(view.container.querySelector('.thought-elapsed')).toBeNull()
  expect(view.container.querySelector('.tool-long-hint')).toBeNull()

  act(() => { vi.advanceTimersByTime(1000) })
  expect(view.container.querySelector('.thought-elapsed')?.textContent).toBe('· 1s')
  expect(view.container.querySelector('.tool-long-hint')).toBeNull()

  act(() => { vi.advanceTimersByTime(3000) })
  expect(view.container.querySelector('.tool-long-hint')).toBeNull()

  act(() => { vi.advanceTimersByTime(2000) })
  expect(view.container.querySelector('.thought-elapsed')?.textContent).toBe('· 6s')
  expect(view.container.querySelector('.tool-long-hint')?.textContent).toBe('· still running')
})

it('marks an agent turn as turn-settled only when transitioning from live to finished', () => {
  const historical = render(createElement(Timeline, { entries: [completed], running: false, actions: {} }))
  expect(historical.container.querySelector('.agent-turn.turn-settled')).toBeNull()
  cleanup()

  const live = render(createElement(Timeline, { entries: [completed], running: true, actions: {} }))
  expect(live.container.querySelector('.agent-turn.is-live')).toBeTruthy()
  expect(live.container.querySelector('.agent-turn.turn-settled')).toBeNull()

  live.rerender(createElement(Timeline, { entries: [completed], running: false, actions: {} }))
  expect(live.container.querySelector('.agent-turn.is-live')).toBeNull()
  expect(live.container.querySelector('.agent-turn.turn-settled')).toBeTruthy()
})
