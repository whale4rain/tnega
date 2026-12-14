import { expect, it } from 'vitest'
import { formatMemoryFile, MAX_MEMORY_OPS, parseMemoryFile, parseMemoryOps } from '../src/index.js'

it('reads operations from plain or fenced JSON and drops malformed ones', () => {
  const reply = '```json\n' + JSON.stringify({ ops: [
    { op: 'write', path: 'a.md', description: 'Read when A', content: '- a', stated_by_user: true },
    { op: 'edit', path: 'b.md', old_text: 'x', new_text: 'y' },
    { op: 'delete', path: 'c.md' },
    { op: 'write', path: 'd.md', content: 'no description' },
    { op: 'rename', path: 'e.md' },
    { op: 'delete' },
    'junk',
  ] }) + '\n```'
  expect(parseMemoryOps(reply)).toEqual([
    { op: 'write', path: 'a.md', description: 'Read when A', content: '- a', statedByUser: true },
    { op: 'edit', path: 'b.md', oldText: 'x', newText: 'y', statedByUser: false },
    { op: 'delete', path: 'c.md' },
  ])
})

it('returns nothing for prose, broken JSON or a missing list, and caps the count', () => {
  expect(parseMemoryOps('NO_CHANGE')).toEqual([])
  expect(parseMemoryOps('{"ops": [')).toEqual([])
  expect(parseMemoryOps('{"changes": []}')).toEqual([])
  const many = { ops: Array.from({ length: MAX_MEMORY_OPS + 5 }, (_, index) => ({ op: 'delete', path: `${index}.md` })) }
  expect(parseMemoryOps(JSON.stringify(many))).toHaveLength(MAX_MEMORY_OPS)
})

it('round-trips the unverified mark through frontmatter', () => {
  const text = formatMemoryFile({ description: 'Read when testing', body: '- fact', updated: '2026-12-14', unverified: true })
  expect(text).toBe('---\ndescription: Read when testing\nupdated: 2026-12-14\nunverified: true\n---\n- fact\n')
  expect(parseMemoryFile(text)).toEqual({ description: 'Read when testing', body: '- fact\n', updated: '2026-12-14', unverified: true })
})

it('reads an optional new description on an edit', () => {
  expect(parseMemoryOps(JSON.stringify({ ops: [{ op: 'edit', path: 'a.md', old_text: 'x', new_text: 'y', stated_by_user: true, description: 'Read when A or B' }] })))
    .toEqual([{ op: 'edit', path: 'a.md', oldText: 'x', newText: 'y', statedByUser: true, description: 'Read when A or B' }])
})
