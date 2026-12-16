import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { libraryLocal } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const step of cleanup.splice(0)) await step() })

async function open(root?: string) {
  const dir = root ?? await mkdtemp(join(tmpdir(), 'tnega-library-'))
  if (!root) cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  await ctx.plugin(libraryLocal, { root: dir })
  cleanup.push(() => ctx.fiber.dispose())
  return { library: ctx.library, dir }
}

it('keeps every version, skips identical bytes, and restores by making a new version', async () => {
  const { library, dir } = await open()
  const first = await library.publish({ title: 'Cost report', content: '<h1>v1</h1>', mediaType: 'text/html', sessionId: 's1', note: 'First draft' })
  expect(first.version).toMatchObject({ version: 1, by: 'agent', note: 'First draft', mediaType: 'text/html' })
  const second = await library.publish({ title: 'Cost report', content: '<h1>v2</h1>', mediaType: 'text/html', artifactId: first.artifact.id, note: 'Added chart' })
  expect(second.version.version).toBe(2)
  const same = await library.publish({ title: 'Cost report', content: '<h1>v2</h1>', mediaType: 'text/html', artifactId: first.artifact.id })
  expect(same.version.version).toBe(2)
  expect(new TextDecoder().decode((await library.content(first.artifact.id, 1)).bytes)).toBe('<h1>v1</h1>')
  const restored = await library.restore(first.artifact.id, 1)
  expect(restored.version).toMatchObject({ version: 3, by: 'user', note: 'Restored v1' })
  expect(new TextDecoder().decode((await library.content(first.artifact.id)).bytes)).toBe('<h1>v1</h1>')
  expect((await library.read(first.artifact.id)).sessionId).toBe('s1')
  expect((await readdir(join(dir, 'content'))).length).toBe(2)
  // A second instance on the same folder (the routes) sees the same artifacts.
  const other = await open(dir)
  expect((await other.library.list()).map(each => each.versions.length)).toEqual([3])
})

it('lists newest change first and rejects bad requests', async () => {
  const { library } = await open()
  const a = await library.publish({ title: 'A', content: 'a' })
  await new Promise(resolve => setTimeout(resolve, 5))
  await library.publish({ title: 'B', content: 'b' })
  await new Promise(resolve => setTimeout(resolve, 5))
  await library.publish({ title: 'A', content: 'a2', artifactId: a.artifact.id })
  expect((await library.list()).map(each => each.title)).toEqual(['A', 'B'])
  await expect(library.publish({ title: ' ', content: 'x' })).rejects.toMatchObject({ code: 'LIBRARY_INVALID' })
  await expect(library.publish({ title: 'x', content: '' })).rejects.toMatchObject({ code: 'LIBRARY_INVALID' })
  await expect(library.publish({ title: 'x', content: 'y', artifactId: 'nope' })).rejects.toMatchObject({ code: 'LIBRARY_NOT_FOUND' })
  await expect(library.content(a.artifact.id, 9)).rejects.toMatchObject({ code: 'LIBRARY_NOT_FOUND' })
})

it('does not lose a version when two publishes race', async () => {
  const { library } = await open()
  const { artifact } = await library.publish({ title: 'Doc', content: '0' })
  await Promise.all(['1', '2', '3'].map(content => library.publish({ title: 'Doc', content, artifactId: artifact.id })))
  expect((await library.read(artifact.id)).versions.map(each => each.version)).toEqual([1, 2, 3, 4])
})
