import { afterEach, expect, it, vi } from 'vitest'
import { api, ApiError } from './api'
import { folderChoice, hostFromInfo, LEGACY_LOCAL_HOST, loadHost } from './host'

afterEach(() => { vi.restoreAllMocks() })

it('reads what a server offers a member: no folder dialog, no terminal, folders to browse', async () => {
  vi.spyOn(api, 'info').mockResolvedValue({ name: 'tnega', protocol: 1, version: '0.6.0', features: { folderPicker: false, folderList: true, terminal: false, browser: false, signIn: true } })
  const host = await loadHost()
  expect(host).toEqual({ server: true, version: '0.6.0', features: { folderPicker: false, folderList: true, terminal: false, browser: false, signIn: true, speech: false, voice: false } })
  expect(folderChoice(host, false)).toBe('browse')
})

it('treats a host from before /api/info as this computer, with everything it had then', async () => {
  vi.spyOn(api, 'info').mockRejectedValue(new ApiError(404, 'not found'))
  await expect(loadHost()).resolves.toBe(LEGACY_LOCAL_HOST)
  expect(folderChoice(LEGACY_LOCAL_HOST, false)).toBe('dialog')
})

it('uses the desktop dialog when the page has one, and a typed path when nothing else is offered', () => {
  const bare = hostFromInfo({ name: 'tnega', protocol: 1, features: {} })
  expect(bare.server).toBe(false)
  expect(folderChoice(bare, true)).toBe('dialog')
  expect(folderChoice(bare, false)).toBe('type')
})
