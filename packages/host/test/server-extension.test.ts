import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Context } from '@tnega/core'
import { startWebServer, type ServerExtensionHost } from '../src/index.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

it('mounts an extension on the root scope with the server\'s hooks, and unmounts it on close', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-server-extension-'))
  cleanup.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  let seen: ServerExtensionHost | undefined
  let disposed = false
  // Remembered secrets go to this test's own home, not the machine's.
  const home = process.env.TNEGA_HOME
  process.env.TNEGA_HOME = join(workspace, 'home')
  cleanup.push(async () => { if (home === undefined) delete process.env.TNEGA_HOME; else process.env.TNEGA_HOME = home })
  const server = await startWebServer({
    port: 0,
    browser: false,
    configFile: join(workspace, 'config.json'),
    settings: { ADDON_MODE: 'file', ADDON_ONLY_FILE: 'from file' },
    extensions: [{
      name: 'test:addon',
      apply(ctx: Context, host: ServerExtensionHost) {
        seen = host
        ctx.fiber.effect(() => host.addProjectExtensions([{ name: 'test:addon-tools', apply() {} }]), 'addon tools')
        ctx.fiber.effect(() => () => { disposed = true }, 'addon')
        ctx.fiber.effect(() => ctx.get('webServer').registerFeature('addon', () => true), 'addon feature')
      },
    }],
  })
  let closed = false
  cleanup.push(async () => { if (!closed) await server.close() })
  if (!seen) throw new Error('the extension was not mounted')
  const host = seen

  // Local mode: no sign-in, Sessions in files, nobody behind a request.
  expect(host.signIn).toBe(false)
  expect(host.databaseUrl).toBeUndefined()
  expect(host.setting('ADDON_ONLY_FILE')).toBe('from file')
  // Given settings are the whole story: the process environment is not read beside them.
  process.env.ADDON_ONLY_ENV = 'env'
  try {
    expect(host.setting('ADDON_ONLY_ENV')).toBeUndefined()
  } finally {
    delete process.env.ADDON_ONLY_ENV
  }
  expect(host.setting('ADDON_MODE')).toBe('file')
  expect(host.setting('ADDON_MISSING')).toBeUndefined()
  expect(await host.secret(workspace, 'NOTHING_SAVED')).toBeUndefined()
  // It remembers a key a person typed into its own setup, and forgets it.
  await host.rememberSecret(workspace, 'ADDON_TOKEN', 'xoxb-1')
  expect(await host.secret(workspace, 'ADDON_TOKEN')).toBe('xoxb-1')
  await expect(host.rememberSecret(workspace, 'bad name', 'x')).rejects.toThrow()
  expect(await host.forgetSecret(workspace, 'ADDON_TOKEN')).toBe(true)
  expect(await host.secret(workspace, 'ADDON_TOKEN')).toBeUndefined()
  expect(await host.forgetSecret(workspace, 'ADDON_TOKEN')).toBe(false)

  // Its routes and features are the server's.
  const info = await (await fetch(`${server.url}/api/info`, { headers: { 'x-tnega-client': '1' } })).json() as { features: Record<string, boolean> }
  expect(info.features.addon).toBe(true)

  // A Project host made after it mounted carries its Project extensions.
  const projects = await host.projectHost(workspace)
  const record = await projects.create({ name: 'Inbox', kind: 'addon-inbox' })
  expect((await projects.list()).find(item => item.id === record.id)?.kind).toBe('addon-inbox')

  await server.close()
  closed = true
  expect(disposed).toBe(true)
})
