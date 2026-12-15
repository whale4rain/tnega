import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { MAX_MEMORY_FILES, parseMemoryFile } from '@tnega/memory'
import { MEMORY_VERSIONS_KEPT, openPgMemory, type PgMemory } from '../src/index.js'

let db: PGlite
let memory: PgMemory
let clock = Date.UTC(2026, 11, 14, 9, 0)

beforeAll(async () => {
  db = new PGlite()
  await db.waitReady
})
afterAll(async () => {
  await db.close()
})
beforeEach(async () => {
  clock = Date.UTC(2026, 11, 14, 9, 0)
  await db.exec('drop table if exists memory_file; drop table if exists memory_change')
  memory = openPgMemory({ sql: db, today: () => '2026-12-14', now: () => clock })
})

const user = { author: 'user' }

it('keeps each owner\'s files apart, with the core as MEMORY.md', async () => {
  const ada = memory.folder('ada')
  const bob = memory.folder('bob')
  await ada.writeFile('MEMORY.md', { body: '# Ada\n\n- Prefers short replies' }, user)
  await ada.writeFile('style.md', { description: 'Read before writing prose', body: 'No em dashes.' }, { author: 'agent' })
  expect(await ada.readFile('MEMORY.md')).toBe('# Ada\n\n- Prefers short replies\n')
  expect(await ada.list()).toEqual([{ path: 'style.md', description: 'Read before writing prose', updated: '2026-12-14', size: expect.any(Number) }])
  expect(await bob.list()).toEqual([])
  expect(await bob.readFile('MEMORY.md')).toBe('')
  expect(parseMemoryFile((await ada.readFile('style.md')) ?? '').body).toBe('No em dashes.\n')
})

it('edits once, marks unverified, refuses secrets and a missing file', async () => {
  const folder = memory.folder('ada')
  await folder.writeFile('notes.md', { description: 'Notes', body: 'Use pnpm.' }, { author: 'dream', unverified: true })
  await folder.editFile('notes.md', 'pnpm', 'pnpm 10', { author: 'agent' })
  expect((await folder.list())[0]?.unverified).toBe(true)
  expect(await folder.readFile('notes.md')).toContain('Use pnpm 10.')
  await expect(folder.editFile('notes.md', 'x', 'y', user)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
  await expect(folder.editFile('gone.md', 'x', 'y', user)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' })
  await expect(folder.writeFile('key.md', { description: 'k', body: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, user)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
  await expect(folder.deleteFile('MEMORY.md', user)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
})

it('records history and restores old contents, including a deletion', async () => {
  const folder = memory.folder('ada')
  await folder.writeFile('plan.md', { description: 'Plan', body: 'One.' }, { author: 'agent' })
  await folder.writeFile('plan.md', { description: 'Plan', body: 'Two.' }, { author: 'dream' })
  await folder.deleteFile('plan.md', { author: 'agent' })
  const history = await folder.history(10)
  expect(history.map(entry => [entry.op, entry.by])).toEqual([['delete', 'agent'], ['write', 'dream'], ['create', 'agent']])
  // Changes in the same millisecond still get distinct times.
  expect(new Set(history.map(entry => entry.at)).size).toBe(3)
  const [deleted, rewritten, created] = history
  if (!deleted || !rewritten || !created) throw new Error('missing history')
  await folder.restore('plan.md', deleted.at, user)
  expect(await folder.readFile('plan.md')).toContain('Two.')
  expect(await folder.previousVersion('plan.md', rewritten.at)).toContain('One.')
  expect(await folder.previousVersion('plan.md', created.at)).toBeNull()
  await folder.restore('plan.md', created.at, user)
  expect(await folder.readFile('plan.md')).toBeUndefined()
  expect((await folder.history(1))[0]).toMatchObject({ op: 'restore', by: 'user' })
})

it('keeps old contents only for the newest versions of a file', async () => {
  const folder = memory.folder('ada')
  for (let index = 0; index <= MEMORY_VERSIONS_KEPT + 2; index++) {
    await folder.writeFile('log.md', { description: 'Log', body: `Entry ${index}.` }, { author: 'agent' })
  }
  const history = await folder.history(100, 'log.md')
  expect(history.filter(entry => entry.restorable)).toHaveLength(MEMORY_VERSIONS_KEPT)
  const oldest = history.at(-1)
  if (!oldest) throw new Error('no history')
  expect(oldest.restorable).toBe(false)
  await expect(folder.restore('log.md', oldest.at, user)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' })
})

it('caps the number of files', async () => {
  const folder = memory.folder('ada')
  expect(await folder.list()).toEqual([])
  await db.query(`insert into memory_file (owner, path, body, updated_at) select 'ada', 'f' || g || '.md', '---\ndescription: x\n---\nx\n', now() from generate_series(1, ${MAX_MEMORY_FILES}) g`)
  await expect(folder.writeFile('one-more.md', { description: 'x', body: 'x' }, user)).rejects.toMatchObject({ code: 'MEMORY_FULL' })
  // The core is not a topic file.
  await folder.writeFile('MEMORY.md', { body: '- ok' }, user)
})

it('answers a malformed change time with nothing, not a database error', async () => {
  const folder = memory.folder('ada')
  expect(await folder.previousVersion('plan.md', '')).toBeUndefined()
  expect(await folder.previousVersion('plan.md', 'yesterday')).toBeUndefined()
  await expect(folder.restore('plan.md', 'not-a-time', user)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' })
  // The core reads as empty before it is written, as on disk.
  expect(await folder.readFile('MEMORY.md')).toBe('')
})
