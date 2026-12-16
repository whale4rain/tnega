import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { fsLocal } from '@tnega/fs-local'
import { libraryLocal } from '@tnega/library-local'
import { tools as toolsPlugin } from '@tnega/tools'
import { toolArtifact } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const step of cleanup.splice(0)) await step() })

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'tnega-tool-artifact-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, 'out'), { recursive: true })
  const ctx = new Context()
  await ctx.plugin(toolsPlugin)
  await ctx.plugin(fsLocal)
  await ctx.plugin(libraryLocal, { root: join(dir, 'library') })
  await ctx.plugin(toolArtifact, { cwd: workspace, sessionId: 'session-1' })
  cleanup.push(() => ctx.fiber.dispose())
  return { ctx, workspace, dir }
}

it('publishes content or a workspace file and revises it as a new version', async () => {
  const { ctx, workspace } = await setup()
  const first = await ctx.tools.execute('publish_artifact', { title: 'Cost report', content: '# Costs', media_type: 'text/markdown' }, {})
  expect(first).toMatchObject({ ok: true, output: { title: 'Cost report', version: 1, media_type: 'text/markdown' } })
  const id = first.ok && typeof first.output === 'object' && first.output !== null ? Reflect.get(first.output, 'artifact_id') : undefined
  await writeFile(join(workspace, 'out', 'report.html'), '<h1>Costs</h1>')
  const second = await ctx.tools.execute('publish_artifact', { title: 'Cost report', path: 'out/report.html', artifact_id: id, note: 'Now a page' }, {})
  expect(second).toMatchObject({ ok: true, output: { artifact_id: id, version: 2, media_type: 'text/html' } })
  expect((await ctx.library.read(String(id))).sessionId).toBe('session-1')
})

it('says what is wrong with a bad call', async () => {
  const { ctx } = await setup()
  await expect(ctx.tools.execute('publish_artifact', { title: 'x' }, {})).resolves.toMatchObject({ ok: false, error: { message: expect.stringMatching(/content or a workspace path/) } })
  await expect(ctx.tools.execute('publish_artifact', { title: 'x', path: '../../etc/passwd' }, {})).resolves.toMatchObject({ ok: false })
  await expect(ctx.tools.execute('publish_artifact', { title: 'x', content: 'a', artifact_id: 'nope' }, {})).resolves.toMatchObject({ ok: false })
})
