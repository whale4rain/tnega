import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { BlackboardError, type BlackboardService } from '@tnega/blackboard'
import { blackboardLocal } from '@tnega/blackboard-local'
import { Context } from '@tnega/core'
import { MemoryError, parseMemoryFile } from '@tnega/memory'
import { blackboardMemoryFolder, memoryFactId, memoryFactPath } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
})

async function board(): Promise<BlackboardService> {
  const root = await mkdtemp(join(tmpdir(), 'tnega-memory-board-'))
  directories.push(root)
  const ctx = new Context()
  await ctx.plugin(blackboardLocal, { root })
  return ctx.get('blackboard')
}

const agent = { author: 'agent' }

it('maps record ids to file paths and back', () => {
  expect(memoryFactPath('auto-memory:3f2a')).toBe('auto-memory+3f2a.md')
  expect(memoryFactId('auto-memory+3f2a.md')).toBe('auto-memory:3f2a')
  expect(() => memoryFactId('notes/deep.md')).toThrow(MemoryError)
  expect(() => memoryFactId('café.md')).toThrow(MemoryError)
})

it('shows existing write_memory and automatic records as files', async () => {
  const bb = await board()
  await bb.commit({ kind: 'memory', id: 'release', data: { text: 'Release tags are pushed by the user.\nThe thread prepares the PR.', tags: ['release'] }, author: 'coordinator', expectedVersion: null })
  await bb.commit({ kind: 'memory', id: 'auto-memory:abc', data: { text: 'Tests run with pnpm.', status: 'candidate', origin: 'automatic' }, author: 'a1', expectedVersion: null })
  const folder = blackboardMemoryFolder(bb)
  const files = await folder.list()
  expect(files.map(file => [file.path, file.description, file.unverified === true])).toEqual([
    ['auto-memory+abc.md', 'Tests run with pnpm.', true],
    ['release.md', 'Release tags are pushed by the user.', false],
  ])
  const text = await folder.readFile('release.md')
  expect(parseMemoryFile(text ?? '').body).toContain('The thread prepares the PR.')
})

it('writes, edits and deletes as record versions, keeping other fields', async () => {
  const bb = await board()
  await bb.commit({ kind: 'memory', id: 'release', data: { text: 'Old text.', tags: ['release'] }, author: 'coordinator', expectedVersion: null })
  const folder = blackboardMemoryFolder(bb)
  await folder.writeFile('release.md', { description: 'Read before a release', body: 'Tags are pushed by the user.' }, agent)
  await folder.editFile('release.md', 'the user', 'Ocean', { author: 'thread' })
  const record = await bb.read('memory', 'release')
  expect(record?.version).toBe(3)
  expect(record?.data).toEqual({ text: 'Tags are pushed by Ocean.', description: 'Read before a release', unverified: false, tags: ['release'] })
  await folder.writeFile('new-note.md', { description: 'A note', body: 'Body.' }, { author: 'dream', unverified: true })
  expect((await folder.list()).find(file => file.path === 'new-note.md')?.unverified).toBe(true)
  await folder.deleteFile('new-note.md', agent)
  expect(await folder.readFile('new-note.md')).toBeUndefined()
  await expect(folder.editFile('missing.md', 'a', 'b', agent)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' })
  await expect(folder.writeFile('key.md', { description: 'k', body: 'sk-abcdefghijklmnopqrstuvwxyz123456' }, agent)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
})

it('reads history from record versions and restores an older one', async () => {
  const bb = await board()
  const folder = blackboardMemoryFolder(bb)
  await folder.writeFile('plan.md', { description: 'The plan', body: 'Version one.' }, agent)
  await new Promise(resolve => setTimeout(resolve, 5))
  await folder.writeFile('plan.md', { description: 'The plan', body: 'Version two.' }, { author: 'dream' })
  const history = await folder.history(10, 'plan.md')
  expect(history.map(entry => [entry.op, entry.by])).toEqual([['write', 'dream'], ['create', 'agent']])
  const latest = history[0]
  if (!latest) throw new Error('no history')
  expect(parseMemoryFile((await folder.previousVersion('plan.md', latest.at)) ?? '').body).toContain('Version one.')
  await folder.restore('plan.md', latest.at, { author: 'user' })
  expect(parseMemoryFile((await folder.readFile('plan.md')) ?? '').body).toContain('Version one.')
  // Undoing the creation deletes the file; undoing that brings it back.
  const created = (await folder.history(10, 'plan.md')).at(-1)
  if (!created) throw new Error('no creation')
  await folder.restore('plan.md', created.at, { author: 'user' })
  expect(await folder.readFile('plan.md')).toBeUndefined()
  expect((await folder.history(1))[0]?.op).toBe('delete')
})

it('turns a concurrent change into a memory error', async () => {
  const bb = await board()
  const folder = blackboardMemoryFolder(bb)
  await folder.writeFile('plan.md', { description: 'The plan', body: 'One.' }, agent)
  // Another thread committed between this write's read and its commit.
  vi.spyOn(bb, 'commit').mockRejectedValueOnce(new BlackboardError('stale', 'BLACKBOARD_CONFLICT'))
  await expect(folder.writeFile('plan.md', { description: 'The plan', body: 'Mine.' }, agent)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
})

it('commits an edit against the version it read', async () => {
  const bb = await board()
  const folder = blackboardMemoryFolder(bb)
  await folder.writeFile('plan.md', { description: 'The plan', body: 'Ship M3.' }, agent)
  const original = bb.commit.bind(bb)
  // Another thread writes between this edit's read and its commit.
  vi.spyOn(bb, 'commit').mockImplementationOnce(async input => {
    await original({ kind: 'memory', id: 'plan', data: { text: 'Theirs.', description: 'The plan' }, author: 'other', expectedVersion: 1 })
    return original(input)
  })
  await expect(folder.editFile('plan.md', 'M3', 'M4', agent)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
  expect(parseMemoryFile((await folder.readFile('plan.md')) ?? '').body).toContain('Theirs.')
})

it('names each change apart when versions land in the same millisecond', async () => {
  const bb = await board()
  const folder = blackboardMemoryFolder(bb)
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 15, 12))
  await folder.writeFile('plan.md', { description: 'The plan', body: 'One.' }, agent)
  await folder.writeFile('plan.md', { description: 'The plan', body: 'Two.' }, agent)
  const history = await folder.history(10, 'plan.md')
  expect(new Set(history.map(entry => entry.at)).size).toBe(2)
  const latest = history[0]
  if (!latest) throw new Error('no history')
  await folder.restore('plan.md', latest.at, agent)
  expect(parseMemoryFile((await folder.readFile('plan.md')) ?? '').body).toContain('One.')
  vi.restoreAllMocks()
})

it('has no MEMORY.md', async () => {
  const folder = blackboardMemoryFolder(await board())
  await expect(folder.writeFile('MEMORY.md', { description: 'd', body: 'x' }, agent)).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
})
