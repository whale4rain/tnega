import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { openMemberUserMemory } from '../src/stores.js'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('gives members their own user memory only on a server with Postgres state', async () => {
  expect(openMemberUserMemory({ sessions: { kind: 'jsonl' } }, '/srv/members')).toBeUndefined()
  expect(openMemberUserMemory({ sessions: { kind: 'postgres', url: 'postgres://localhost/x' } }, undefined)).toBeUndefined()
})

// Making links needs a privilege on Windows.
it.skipIf(process.platform === 'win32')('finds the member behind a link, and none for the owner\'s folders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tnega-member-memory-'))
  roots.push(root)
  await mkdir(join(root, 'members', 'mia', 'app'), { recursive: true })
  await mkdir(join(root, 'owner'), { recursive: true })
  await symlink(join(root, 'members'), join(root, 'people'))
  // No query is made until a folder is used, so no database is needed here.
  const memory = openMemberUserMemory({ sessions: { kind: 'postgres', url: 'postgres://localhost/x' } }, join(root, 'people'))
  if (!memory) throw new Error('expected member memory')
  try {
    expect(memory.forWorkspace(join(root, 'members', 'mia', 'app'))).toBeDefined()
    expect(memory.forWorkspace(join(root, 'people', 'mia'))).toBeDefined()
    expect(memory.forWorkspace(join(root, 'owner'))).toBeUndefined()
  } finally {
    await memory.close()
  }
})
