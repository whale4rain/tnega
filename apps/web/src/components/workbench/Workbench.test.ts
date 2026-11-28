// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, render } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { api } from '../../lib/api'
import { HostContext, LEGACY_LOCAL_HOST, type Host } from '../../lib/host'
import { INITIAL_WORKBENCH } from '../../lib/workbench'
import { Workbench } from './Workbench'

beforeAll(() => {
  vi.spyOn(api, 'fileTree').mockResolvedValue({ path: '', entries: [] })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ path: '', entries: [], changes: [], terminals: [] }), { status: 200 })))
})
afterEach(() => { cleanup() })
afterAll(() => { vi.unstubAllGlobals() })

function workbench(host: Host) {
  return createElement(HostContext.Provider, { value: host }, createElement(Workbench, {
    workspace: '/work',
    state: { ...INITIAL_WORKBENCH, open: true, active: 'terminal' },
    onChange: vi.fn(),
    onClose: vi.fn(),
    width: 480,
    onResize: vi.fn(),
    browser: false,
    changeCount: undefined,
    onChangeCount: vi.fn(),
  }))
}

it('has no terminal where the host offers none, and shows Files instead of an empty terminal tab', () => {
  const server: Host = { server: true, features: { folderPicker: false, folderList: true, terminal: false, browser: false, signIn: true } }
  const view = render(workbench(server))
  expect(view.queryByRole('tab', { name: 'Terminal' })).toBeNull()
  expect(view.getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true')
})

it('keeps the terminal on this computer', () => {
  const view = render(workbench(LEGACY_LOCAL_HOST))
  expect(view.getByRole('tab', { name: 'Terminal' }).getAttribute('aria-selected')).toBe('true')
})
