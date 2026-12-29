import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { configureTerminalEnvironment, TerminalManager, type PtyLike, type PtySpawn } from '../src/index.js'

it('starts a terminal with the environment a host filter leaves, and the whole one once undone', async () => {
  const seen: Array<Record<string, string>> = []
  const pty: PtyLike = { onData: () => undefined, onExit: () => undefined, write: () => undefined, resize: () => undefined, kill: () => undefined }
  const spawn: PtySpawn = (_shell, _args, options) => {
    seen.push(options.env)
    return pty
  }
  process.env.TNEGA_TEST_TERMINAL_KEY = 'server-key'
  const terminals = new TerminalManager({ spawn, shell: { shell: '/bin/sh', args: [] } })
  const undo = configureTerminalEnvironment(env => Object.fromEntries(Object.entries(env).filter(([name]) => !name.endsWith('_KEY'))))
  try {
    await terminals.create(tmpdir())
  } finally {
    undo()
  }
  await terminals.create(tmpdir())
  delete process.env.TNEGA_TEST_TERMINAL_KEY
  expect(seen[0]).not.toHaveProperty('TNEGA_TEST_TERMINAL_KEY')
  expect(seen[0]).toMatchObject({ TERM: 'xterm-256color' })
  expect(seen[1]).toMatchObject({ TNEGA_TEST_TERMINAL_KEY: 'server-key' })
})
