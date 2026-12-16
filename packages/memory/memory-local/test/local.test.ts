import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@tnega/core'
import { MemoryError, type MemoryFolder } from '@tnega/memory'
import { memoryLocal } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

it('keeps global and project memory in separate files and deduplicates explicit saves', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-'))
  directories.push(cwd)
  const globalFile = join(cwd, 'home', 'MEMORY.md')
  const root = new Context()
  try {
    await root.plugin(memoryLocal, { cwd, globalFile })
    const memory = root.memory
    expect(await memory.read('global')).toBe('')
    expect(await memory.read('project')).toBe('')
    await memory.rememberGlobal('Prefers concise answers')
    await memory.rememberGlobal('Prefers concise answers')
    await memory.writeProject('# Project memory\n\n- Use pnpm')
    expect(await memory.read('global')).toContain('- Prefers concise answers')
    expect((await readFile(globalFile, 'utf8')).match(/Prefers concise answers/g)).toHaveLength(1)
    expect(await readFile(join(cwd, '.tnega', 'MEMORY.md'), 'utf8')).toContain('- Use pnpm')
  } finally {
    await root.fiber.dispose()
  }
})

it('rejects oversized project memory without replacing the previous version', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-'))
  directories.push(cwd)
  const root = new Context()
  try {
    await root.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'global.md') })
    await root.memory.writeProject('- Keep this')
    expect(() => root.memory.writeProject('x'.repeat(4_001)))
      .toThrowError(new MemoryError('project memory exceeds its 4000 character limit', 'MEMORY_FULL'))
    expect(await root.memory.read('project')).toBe('- Keep this\n')
  } finally {
    await root.fiber.dispose()
  }
})
it('keeps global memory in the Tnega home so TNEGA_HOME can isolate it', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-'))
  const home = await mkdtemp(join(tmpdir(), 'tnega-memory-home-'))
  directories.push(cwd, home)
  const previous = process.env.TNEGA_HOME
  process.env.TNEGA_HOME = home
  const root = new Context()
  try {
    await root.plugin(memoryLocal, { cwd })
    await root.memory.rememberGlobal('Lives in the home')
    expect(readFileSync(join(home, 'MEMORY.md'), 'utf8')).toContain('- Lives in the home')
  } finally {
    if (previous === undefined) delete process.env.TNEGA_HOME
    else process.env.TNEGA_HOME = previous
    await root.fiber.dispose()
  }
})

describe('topic files', () => {
  async function open() {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-'))
    directories.push(cwd)
    const root = new Context()
    await root.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md'), today: () => '2026-12-14' })
    return { cwd, root, memory: root.memory }
  }

  it('stores topic files beside the core with provider-owned frontmatter and history', async () => {
    const { cwd, root, memory } = await open()
    try {
      await memory.writeFile('project', 'decisions/auth.md', { description: ' Read when  touching tokens ', body: '---\ndescription: ignored\nupdated: 1999-01-01\n---\n- Tokens in Postgres' }, { author: 'agent' })
      expect(await readFile(join(cwd, '.tnega', 'memory', 'decisions', 'auth.md'), 'utf8'))
        .toBe('---\ndescription: Read when touching tokens\nupdated: 2026-12-14\n---\n- Tokens in Postgres\n')
      expect(await memory.list('project')).toEqual([{ path: 'decisions/auth.md', description: 'Read when touching tokens', updated: '2026-12-14', size: expect.any(Number) }])
      expect(await memory.list('global')).toEqual([])
      await memory.editFile('project', 'decisions/auth.md', 'Postgres', 'Postgres (shared by nodes)', { author: 'dream' })
      expect(await memory.readFile('project', 'decisions/auth.md')).toContain('Postgres (shared by nodes)')
      await memory.deleteFile('project', 'decisions/auth.md', { author: 'user' })
      expect(await memory.readFile('project', 'decisions/auth.md')).toBeUndefined()
      expect((await memory.history('project')).map(entry => `${entry.op}:${entry.by}`)).toEqual(['delete:user', 'write:dream', 'create:agent'])
    } finally {
      await root.fiber.dispose()
    }
  })

  it('reads and edits the core through MEMORY.md and keeps it undeletable', async () => {
    const { root, memory } = await open()
    try {
      await memory.writeProject('- Use pnpm')
      expect(await memory.readFile('project', 'MEMORY.md')).toBe('- Use pnpm\n')
      await memory.editFile('project', 'MEMORY.md', 'pnpm', 'pnpm 10', { author: 'agent' })
      expect(await memory.read('project')).toBe('- Use pnpm 10\n')
      await expect(memory.deleteFile('project', 'MEMORY.md', { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      expect((await memory.history('project'))[0]).toMatchObject({ op: 'edit', by: 'agent', path: 'MEMORY.md' })
    } finally {
      await root.fiber.dispose()
    }
  })

  it('fences paths, requires a description and refuses secrets', async () => {
    const { root, memory } = await open()
    try {
      for (const path of ['../escape.md', '/../x.md', 'a/../../b.md', '.hidden.md', 'notes.txt', 'a\\b.md', 'a/b/c/d.md']) {
        await expect(memory.writeFile('project', path, { description: 'x', body: 'y' }, { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      }
      await expect(memory.writeFile('project', 'a.md', { body: 'y' }, { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(memory.writeFile('project', 'keys.md', { description: 'Keys', body: 'token sk-abcdefghijklmnopqrstuvwx' }, { author: 'agent' })).rejects.toThrow(/credential/)
      await expect(memory.editFile('project', 'missing.md', 'a', 'b', { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' })
      expect(await memory.list('project')).toEqual([])
    } finally {
      await root.fiber.dispose()
    }
  })

  it('restores a file to before any change, including a delete and the core', async () => {
    const { root, memory } = await open()
    try {
      await memory.writeFile('project', 'a.md', { description: 'A', body: '- one' }, { author: 'agent' })
      await memory.editFile('project', 'a.md', 'one', 'two', { author: 'dream' })
      await memory.deleteFile('project', 'a.md', { author: 'agent' })
      const [deleted, edited, created] = await memory.history('project', 10, 'a.md')
      expect([deleted?.op, edited?.op, created?.op]).toEqual(['delete', 'write', 'create'])
      expect(created?.restorable).toBe(true)
      // Undo the delete: the file comes back as it was.
      await memory.restore('project', 'a.md', deleted!.at, { author: 'user' })
      expect(await memory.readFile('project', 'a.md')).toContain('- two')
      // Undo the dream's edit.
      await memory.restore('project', 'a.md', edited!.at, { author: 'user' })
      expect(await memory.readFile('project', 'a.md')).toContain('- one')
      expect(await memory.previousVersion('project', 'a.md', edited!.at)).toContain('- one')
      // Undo the creation: the file goes away.
      await memory.restore('project', 'a.md', created!.at, { author: 'user' })
      expect(await memory.readFile('project', 'a.md')).toBeUndefined()
      expect((await memory.history('project', 1))[0]).toMatchObject({ op: 'restore', by: 'user', path: 'a.md' })
      await memory.writeProject('- first')
      await memory.writeProject('- second', { author: 'dream' })
      await memory.restore('project', 'MEMORY.md', (await memory.history('project', 1, 'MEMORY.md'))[0]!.at, { author: 'user' })
      expect(await memory.read('project')).toBe('- first\n')
      await expect(memory.restore('project', 'a.md', '2000-01-01T00:00:00.000Z', { author: 'user' })).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' })
    } finally {
      await root.fiber.dispose()
    }
  })

  it('refuses an edit whose text is not found exactly once', async () => {
    const { root, memory } = await open()
    try {
      await memory.writeFile('project', 'a.md', { description: 'A', body: '- x\n- x' }, { author: 'agent' })
      await expect(memory.editFile('project', 'a.md', '- x', '- y', { author: 'agent' })).rejects.toThrow(/2 times/)
      await expect(memory.editFile('project', 'a.md', '- z', '- y', { author: 'agent' })).rejects.toThrow(/0 times/)
    } finally {
      await root.fiber.dispose()
    }
  })
})

describe('user memory kept elsewhere', () => {
  it('serves the user scope, core included, from the given folder and leaves the home file alone', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-user-'))
    const files = new Map<string, string>()
    const user: MemoryFolder = {
      async list() { return [...files.keys()].filter(path => path !== 'MEMORY.md').map(path => ({ path, description: 'd', size: 1 })) },
      async readFile(path) { return files.get(path) },
      async writeFile(path, topic) { files.set(path, path === 'MEMORY.md' ? `${topic.body.trim()}\n` : topic.body) },
      async editFile() {},
      async deleteFile(path) { files.delete(path) },
      async history() { return [] },
      async previousVersion() { return undefined },
      async restore() {},
    }
    const ctx = new Context()
    try {
      await ctx.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md'), user })
      await ctx.memory.rememberGlobal('Prefers short replies')
      await ctx.memory.writeFile('global', 'style.md', { description: 'Style', body: 'No em dashes.' }, { author: 'user' })
      expect(await ctx.memory.read('global')).toBe('# User preferences\n\n- Prefers short replies\n')
      expect((await ctx.memory.list('global')).map(file => file.path)).toEqual(['style.md'])
      await expect(readFile(join(cwd, 'home', 'MEMORY.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      // The workspace scope stays in the workspace.
      await ctx.memory.writeProject('- Use pnpm')
      expect(readFileSync(join(cwd, '.tnega', 'MEMORY.md'), 'utf8')).toBe('- Use pnpm\n')
    } finally {
      await ctx.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('links', () => {
  // Making links needs a privilege on Windows.
  it.skipIf(process.platform === 'win32')('refuses memory paths that go through a link, for reading, writing and listing', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-link-'))
    const outside = await mkdtemp(join(tmpdir(), 'tnega-memory-outside-'))
    const ctx = new Context()
    try {
      await writeFile(join(outside, 'secret.md'), '---\ndescription: host secret\n---\ntoken\n')
      await mkdir(join(cwd, '.tnega', 'memory'), { recursive: true })
      await symlink(join(outside, 'secret.md'), join(cwd, '.tnega', 'memory', 'leak.md'))
      await symlink(outside, join(cwd, '.tnega', 'memory', 'dir'))
      await ctx.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md') })
      await expect(ctx.memory.readFile('project', 'leak.md')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.writeFile('project', 'leak.md', { description: 'd', body: 'x' }, { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.writeFile('project', 'dir/new.md', { description: 'd', body: 'x' }, { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.deleteFile('project', 'leak.md', { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      expect(readFileSync(join(outside, 'secret.md'), 'utf8')).toContain('token')
      // Links never show in the list.
      expect(await ctx.memory.list('project')).toEqual([])
      // A linked core is refused too.
      await symlink(join(outside, 'secret.md'), join(cwd, '.tnega', 'MEMORY.md'))
      await expect(ctx.memory.read('project')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.writeProject('- x')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
    } finally {
      await ctx.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('does not move a linked legacy memory.md into place', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-link-'))
    const outside = await mkdtemp(join(tmpdir(), 'tnega-memory-outside-'))
    const ctx = new Context()
    try {
      await writeFile(join(outside, 'secret'), 'host secret\n')
      await mkdir(join(cwd, '.tnega'), { recursive: true })
      await symlink(join(outside, 'secret'), join(cwd, '.tnega', 'memory.md'))
      await ctx.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md') })
      await expect(ctx.memory.read('project')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.readFile('project', 'MEMORY.md')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.writeProject('- x')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      expect(readFileSync(join(outside, 'secret'), 'utf8')).toBe('host secret\n')
    } finally {
      await ctx.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('refuses a linked .tnega folder', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-link-'))
    const outside = await mkdtemp(join(tmpdir(), 'tnega-memory-outside-'))
    const ctx = new Context()
    try {
      await symlink(outside, join(cwd, '.tnega'))
      await ctx.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md') })
      await expect(ctx.memory.writeFile('project', 'a.md', { description: 'd', body: 'x' }, { author: 'agent' })).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
      await expect(ctx.memory.list('project')).rejects.toMatchObject({ code: 'MEMORY_INVALID' })
    } finally {
      await ctx.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('edits at the same time', () => {
  it('keeps both of two edits made together, and a body that starts with a rule', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-race-'))
    const ctx = new Context()
    try {
      await ctx.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md') })
      await ctx.memory.writeFile('project', 'notes.md', { description: 'Notes', body: '- one\n- two' }, { author: 'agent' })
      await Promise.all([
        ctx.memory.editFile('project', 'notes.md', '- one', '- ONE', { author: 'agent' }),
        ctx.memory.editFile('project', 'notes.md', '- two', '- TWO', { author: 'dream' }),
      ])
      const text = await ctx.memory.readFile('project', 'notes.md')
      expect(text).toContain('- ONE')
      expect(text).toContain('- TWO')
      await ctx.memory.writeFile('project', 'ruled.md', { description: 'Ruled', body: '---\nA section\n---\nMore' }, { author: 'agent' })
      expect(await ctx.memory.readFile('project', 'ruled.md')).toContain('---\nA section\n---\nMore')
    } finally {
      await ctx.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('change times', () => {
  it('names each change apart across providers writing in one millisecond', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'tnega-memory-at-'))
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 11, 15, 12))
    const first = new Context()
    const second = new Context()
    try {
      await first.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md') })
      await second.plugin(memoryLocal, { cwd, globalFile: join(cwd, 'home', 'MEMORY.md') })
      await first.memory.writeFile('project', 'a.md', { description: 'A', body: 'One.' }, { author: 'agent' })
      await second.memory.writeFile('project', 'a.md', { description: 'A', body: 'Two.' }, { author: 'user' })
      const history = await first.memory.history('project', 10, 'a.md')
      expect(new Set(history.map(entry => entry.at)).size).toBe(2)
    } finally {
      vi.useRealTimers()
      await first.fiber.dispose()
      await second.fiber.dispose()
      await rm(cwd, { recursive: true, force: true })
    }
  })
})
