import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { SessionLog } from '@tnega/session'
import { ToolInputError } from '@tnega/tools'
import { parseRef, recallTool } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function compacted() {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-recall-'))
  directories.push(dir)
  const session = new SessionLog(join(dir, 'session.jsonl'))
  await session.init()
  await session.append('system/message', { content: 'persona' })
  const first = await session.append('user/message', { content: 'read the lease module' })
  await session.append('assistant/message', { content: '', toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/lease.ts' } }] })
  await session.append('tool/result', { id: 'r1', toolCallId: 'c1', name: 'read_file', ok: true, output: 'export const LEASE_TTL = 30' })
  await session.append('assistant/message', { content: 'The TTL is 30 seconds.' })
  const kept = await session.append('user/message', { content: 'now raise it' })
  await session.append('assistant/message', { content: 'Raised.' })
  const span = await session.compactionSpan({ keep: 2 })
  await session.compact({ through: span.at(-1)!.seq, messages: [{ role: 'system', content: 'summary' }] })
  const tool = recallTool(() => session)
  const call = (input: Record<string, unknown>) => tool.execute(input, {})
  return { session, call, first: first.seq, kept: kept.seq }
}

it('reads the original messages and tool results of a compacted range', async () => {
  const { session, call, first, kept } = await compacted()
  try {
    expect((await session.deriveMessages()).map(message => message.content)).toEqual(['summary', 'now raise it', 'Raised.'])
    const text = String(await call({ ref: `#${first}-${kept - 1}` }))
    expect(text).toContain(`#${first} user: read the lease module`)
    expect(text).toContain('call read_file({"path":"src/lease.ts"})')
    expect(text).toContain('tool read_file:\nexport const LEASE_TTL = 30')
    expect(text).toContain('The TTL is 30 seconds.')
    expect(text).not.toContain('now raise it')
  } finally {
    await session.close()
  }
})

it('finds words only in messages that left the context', async () => {
  const { session, call, first } = await compacted()
  try {
    expect(String(await call({ query: 'lease_ttl' }))).toMatch(/^#\d+ tool: .*LEASE_TTL = 30/)
    expect(String(await call({ query: 'raise' }))).toBe('No compacted message matches "raise".')
    expect(String(await call({ query: 'lease module' }))).toContain(`#${first} user`)
  } finally {
    await session.close()
  }
})

it('pages a long range and points at the rest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-recall-page-'))
  directories.push(dir)
  const session = new SessionLog(join(dir, 'session.jsonl'))
  await session.init()
  try {
    const seqs: number[] = []
    for (let index = 0; index < 5; index += 1) {
      seqs.push((await session.append('user/message', { content: `${index} ${'x'.repeat(9_000)}` })).seq)
    }
    const text = String(await recallTool(() => session).execute({ ref: `${seqs[0]}-${seqs[4]}` }, {}))
    expect(text).toContain(`[more: recall({ ref: "#${seqs[2]}-${seqs[4]}" })]`)
    expect(text.length).toBeLessThan(25_000)
  } finally {
    await session.close()
  }
})

it('lists the newest matches first and says when it cut the list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-recall-hits-'))
  directories.push(dir)
  const session = new SessionLog(join(dir, 'session.jsonl'))
  await session.init()
  try {
    const seqs: number[] = []
    for (let index = 0; index < 25; index += 1) {
      seqs.push((await session.append('user/message', { content: `needle ${index}` })).seq)
    }
    const kept = await session.append('user/message', { content: 'kept' })
    await session.compact({ through: kept.seq - 1, messages: [{ role: 'system', content: 'summary' }] })
    const text = String(await recallTool(() => session).execute({ query: 'needle' }, {}))
    const lines = text.split('\n').filter(line => line.startsWith('#'))
    expect(lines).toHaveLength(20)
    expect(lines[0]).toContain(`#${seqs[24]} user: needle 24`)
    expect(text).toContain('Showing the 20 newest matches')
    const few = String(await recallTool(() => session).execute({ query: 'needle 3' }, {}))
    expect(few).not.toContain('newest matches')
  } finally {
    await session.close()
  }
})

it('rejects a malformed or reversed ref', async () => {
  expect(parseRef('#7')).toEqual({ start: 7, end: 7 })
  expect(parseRef(' 7 - #9 ')).toEqual({ start: 7, end: 9 })
  expect(() => parseRef('seven')).toThrow(ToolInputError)
  expect(() => parseRef('#9-7')).toThrow(ToolInputError)
  await expect(recallTool(() => undefined).execute({}, {})).rejects.toThrow(ToolInputError)
})
