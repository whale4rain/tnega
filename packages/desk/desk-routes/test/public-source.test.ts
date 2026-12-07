import { expect, it } from 'vitest'
import type { SourceRecord } from '@tnega/desk'
import { shownSource } from '../src/index.js'

const feishu: SourceRecord = {
  id: 'src-f', deskId: 'd', kind: 'feishu', name: 'acme', enabled: true, state: {}, createdAt: 1, hookId: 'abc', hookSecret: 'encrypt-key',
  config: { appId: 'cli_a1', botOpenId: 'ou_bot', verificationToken: 'token-1234' },
}

it('leaves out the keys its kind keeps private, and never the secret', () => {
  const shown = shownSource(feishu, { privateConfig: ['verificationToken'] })
  expect(shown.config).toEqual({ appId: 'cli_a1', botOpenId: 'ou_bot' })
  expect(shown.hookPath).toBe('/hooks/abc')
  expect(JSON.stringify(shown)).not.toContain('encrypt-key')
})

it('shows no configuration for a kind this server no longer has', () => {
  const shown = shownSource(feishu, undefined)
  expect(shown.config).toEqual({})
  expect(JSON.stringify(shown)).not.toContain('token-1234')
})
