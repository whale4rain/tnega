/**
 * Contract: the file tool suites, run again with `ctx.fs` served by the Go
 * daemon. Every test of `@tnega/tool-fs` must pass unchanged when the files
 * are behind `tnega-daemon`. Host layer: it needs the Go toolchain.
 */
import { afterAll, expect, it, vi } from 'vitest'
import type { Context } from '@tnega/core'

vi.mock('@tnega/fs-local', async () => {
  const actual = await vi.importActual<typeof import('@tnega/fs-local')>('@tnega/fs-local')
  return {
    ...actual,
    fsLocal: {
      name: 'fs-local',
      async apply(ctx: Context) {
        const { goFsLocal } = await import('./go-daemon.js')
        goFsLocal.apply(ctx)
      },
    },
  }
})

const { canRunGoDaemon } = await import('./go-daemon.js')

afterAll(async () => {
  if (!canRunGoDaemon) return
  const { closeGoDaemons } = await import('./go-daemon.js')
  // The suite really went through the Go daemon.
  expect(await closeGoDaemons()).toBeGreaterThan(0)
})

if (canRunGoDaemon) {
  await import('../../../fs/tool-fs/test/fs-tools.test.js')
  await import('../../../fs/tool-fs/test/read-budget.test.js')
} else {
  it.skip('needs the Go toolchain (and not Windows yet)', () => undefined)
}
