// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { api } from '../../lib/api'
import { HostContext, LEGACY_LOCAL_HOST, type Host } from '../../lib/host'
import { INITIAL_WORKBENCH, type WorkbenchState } from '../../lib/workbench'
import { Workbench } from './Workbench'

beforeAll(() => {
  vi.spyOn(api, 'fileTree').mockResolvedValue({ path: '', entries: [] })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ path: '', entries: [], changes: [], terminals: [] }), { status: 200 })))
})
afterEach(() => { cleanup() })
afterAll(() => { vi.unstubAllGlobals() })

const TERMINAL_AND_FILES: WorkbenchState = { ...INITIAL_WORKBENCH, open: true, active: 'terminal', tools: ['terminal', 'files'] }

function workbench(host: Host, state: WorkbenchState = TERMINAL_AND_FILES, onChange = vi.fn()) {
  return createElement(HostContext.Provider, { value: host }, createElement(Workbench, {
    workspace: '/work',
    state,
    onChange,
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

it('lists what it can open, with shortcuts, while no tab is open, and opens the one you pick', () => {
  const onChange = vi.fn()
  const view = render(workbench(LEGACY_LOCAL_HOST, { ...INITIAL_WORKBENCH, open: true }, onChange))
  expect(view.queryAllByRole('tab')).toHaveLength(0)
  const list = view.getByRole('list', { name: 'Open in the side panel' })
  expect([...list.querySelectorAll('.wb-launcher-label')].map(item => item.textContent)).toEqual(['Overview', 'Changes', 'Files', 'Terminal', 'Memory', 'Side chat'])
  fireEvent.click(view.getByRole('button', { name: 'Changes (Ctrl+Shift+D)' }))
  const update = onChange.mock.calls[0]?.[0]
  expect(typeof update === 'function' && update({ ...INITIAL_WORKBENCH, open: true })).toMatchObject({ active: 'changes', tools: ['changes'] })
})

it('closes a tool tab from its ✕ and opens others from +', () => {
  const onChange = vi.fn()
  const view = render(workbench(LEGACY_LOCAL_HOST, TERMINAL_AND_FILES, onChange))
  fireEvent.click(view.getByRole('button', { name: 'Close Terminal' }))
  const close = onChange.mock.calls[0]?.[0]
  expect(typeof close === 'function' && close(TERMINAL_AND_FILES)).toMatchObject({ active: 'files', tools: ['files'] })
  fireEvent.click(view.getByRole('button', { name: 'Open a tab' }))
  fireEvent.click(view.getByRole('menuitem', { name: /^Side chat/ }))
  const side = onChange.mock.calls[1]?.[0]
  expect(typeof side === 'function' && side(TERMINAL_AND_FILES)).toMatchObject({ active: 'side-chat' })
})
