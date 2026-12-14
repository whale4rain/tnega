import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { LLMAdapter } from '@tnega/agent'
import { SessionLog, type SessionEvent } from '@tnega/session'
import { autoContextBudget, buildCompactionIndex, INDEX_HEADING, splitIndex, SUMMARY_PREFIX } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface Call { name: string; args: Record<string, unknown>; ok?: boolean }

/** Real log events: append turns to a fresh Session and read them back. */
async function log(turns: Array<{ ask: string; calls: Call[]; reply: string }>, persona = true): Promise<SessionEvent[]> {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-index-'))
  directories.push(dir)
  const session = new SessionLog(join(dir, 'session.jsonl'))
  await session.init()
  if (persona) await session.append('system/message', { content: 'persona' })
  for (const turn of turns) {
    await session.append('user/message', { content: turn.ask })
    for (const [index, call] of turn.calls.entries()) {
      const id = `${turn.ask}-${index}`
      await session.append('assistant/message', { content: '', toolCalls: [{ id, name: call.name, arguments: call.args }] })
      await session.append('tool/result', { id: `r-${id}`, toolCallId: id, name: call.name, ok: call.ok !== false, output: 'out' })
    }
    await session.append('assistant/message', { content: turn.reply })
  }
  const events = await session.read()
  await session.close()
  return events.filter(event => event.type !== 'meta')
}

describe('compaction index', () => {
  it('lists each user turn with its log range, request, tools and ending', async () => {
    const events = await log([
      { ask: 'fix the flaky lease test', calls: [
        { name: 'read_file', args: { path: 'src/pg.ts' } },
        { name: 'shell', args: { command: 'pnpm test leases' }, ok: false },
        { name: 'read_file', args: { path: 'test/pg.test.ts' } },
      ], reply: 'Fixed the race.' },
      { ask: 'also add a guard', calls: [{ name: 'edit_file', args: { path: 'src/pg.ts', old: 'a', new: 'b' } }], reply: 'Done.' },
    ])
    const asks = events.filter(event => event.type === 'user/message').map(event => event.seq)
    const last = events.at(-1)!.seq
    expect(buildCompactionIndex(events).split('\n')).toEqual([
      `#${asks[0]}-${asks[1]! - 1} · "fix the flaky lease test" · read_file src/pg.ts, test/pg.test.ts; shell pnpm test leases (failed) · → "Fixed the race."`,
      `#${asks[1]}-${last} · "also add a guard" · edit_file src/pg.ts · → "Done."`,
    ])
  })

  it('carries an earlier index forward and folds the oldest lines to stay small', async () => {
    const previous = Array.from({ length: 80 }, (_, index) => `#${index * 10 + 1}-${index * 10 + 9} · "old request ${index}" · ${'read_file some/long/path.ts, '.repeat(4)}`).join('\n')
    const events = await log([{ ask: 'newest', calls: [], reply: 'ok' }], false)
    const index = buildCompactionIndex(events, previous)
    expect(index.length).toBeLessThanOrEqual(6_000)
    const lines = index.split('\n')
    expect(lines.at(-1)).toBe(`#${events[0]!.seq}-${events[1]!.seq} · "newest" · → "ok"`)
    expect(lines[0]).toMatch(/^#1-\d+ · /)
  })

  it('keeps the index apart from the narrative the model rewrites', async () => {
    const events = await log([{ ask: 'next', calls: [], reply: 'fine' }], false)
    const prompts: string[] = []
    const llm: LLMAdapter = { async complete(messages) {
      prompts.push(String(messages[1]?.content))
      return { content: '## Goal\nShip it', finishReason: 'stop' }
    } }
    const budget = autoContextBudget({ llm: () => llm })
    const earlier = `## Goal\nOld\n\n${INDEX_HEADING}\nhint\n#2-9 · "first ask"`
    const [summary] = await budget.summarize!([
      { role: 'system', content: 'persona' },
      { role: 'system', content: `${SUMMARY_PREFIX}${earlier}` },
      { role: 'user', content: 'next' },
    ], { tokens: 1, limit: 2, ratio: 0.8 }, { events })
    expect(prompts[0]).toContain('<previous-summary>\n## Goal\nOld\n</previous-summary>')
    expect(prompts[0]).not.toContain('first ask')
    const { narrative, index } = splitIndex(summary!.content.slice(SUMMARY_PREFIX.length))
    expect(narrative).toBe('## Goal\nShip it')
    expect(index?.split('\n').filter(line => line.startsWith('#'))).toEqual(['#2-9 · "first ask"', `#${events[0]!.seq}-${events[1]!.seq} · "next" · → "fine"`])
  })
})
