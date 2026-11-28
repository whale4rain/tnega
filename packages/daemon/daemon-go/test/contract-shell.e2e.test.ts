/**
 * Contract: the builtin tool suite (files, `shell`, `http_get`), run again
 * with every command going through the Go daemon (`http/fetch` has its own
 * test in go-daemon.e2e.test.ts). Host layer: it needs the
 * Go toolchain.
 */
import { afterAll, expect, it, vi } from 'vitest'
import type { ExecutionProvider } from '@tnega/process'

vi.mock('@tnega/process-local', async () => {
  const actual = await vi.importActual<typeof import('@tnega/process-local')>('@tnega/process-local')
  let remote: Promise<ExecutionProvider> | undefined
  const provider = (): Promise<ExecutionProvider> => remote ??= import('./go-daemon.js')
    .then(module => module.goExecution(() => actual.localExecutionProvider.describeShell?.() ?? ''))
  const local: ExecutionProvider = {
    runShell: async request => await (await provider()).runShell(request),
    runProcess: async request => await (await provider()).runProcess(request),
    // As in the TypeScript contract: the suite stubs the global fetch, which lives in this process.
    fetchHttp: async request => await actual.localExecutionProvider.fetchHttp(request),
    startShell: async request => await (await provider()).startShell!(request),
    startProcess: async request => await (await provider()).startProcess!(request),
    describeShell: () => actual.localExecutionProvider.describeShell?.() ?? '',
  }
  return { ...actual, localExecutionProvider: local }
})

const { canRunGoDaemon } = await import('./go-daemon.js')

afterAll(async () => {
  if (!canRunGoDaemon) return
  const { closeGoDaemons } = await import('./go-daemon.js')
  expect(await closeGoDaemons()).toBeGreaterThan(0)
})

if (canRunGoDaemon) {
  await import('../../../runtime/test/builtins.test.js')
} else {
  it.skip('needs the Go toolchain (and not Windows yet)', () => undefined)
}
