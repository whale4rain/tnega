// @vitest-environment jsdom
import { createElement, useState } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { api } from '../../lib/api'
import { HostContext, LEGACY_LOCAL_HOST, type Host } from '../../lib/host'
import { INITIAL_WORKBENCH, type WorkbenchState } from '../../lib/workbench'
import { CHAT_MIN_WIDTH, Workbench, workbenchMaxWidth } from './Workbench'

beforeAll(() => {
  vi.spyOn(api, 'fileTree').mockResolvedValue({ path: '', entries: [] })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ path: '', entries: [], changes: [], terminals: [] }), { status: 200 })))
})
afterEach(() => { cleanup() })
afterAll(() => { vi.unstubAllGlobals() })

const TERMINAL_AND_FILES: WorkbenchState = { ...INITIAL_WORKBENCH, open: true, active: 'terminal', tools: ['terminal', 'files'] }

function workbench(host: Host, state: WorkbenchState = TERMINAL_AND_FILES, onChange: (update: (state: WorkbenchState) => WorkbenchState) => void = vi.fn()) {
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

it('moves focus to the remaining active tab or + trigger when closing tabs', async () => {
  function Stateful() {
    const [state, setState] = useState<WorkbenchState>(TERMINAL_AND_FILES)
    return workbench(LEGACY_LOCAL_HOST, state, setState)
  }
  const view = render(createElement(Stateful))
  fireEvent.click(view.getByRole('button', { name: 'Close Terminal' }))
  await waitFor(() => {
    const filesTab = view.getByRole('tab', { name: 'Files' })
    expect(filesTab.contains(document.activeElement)).toBe(true)
  })
  fireEvent.click(view.getByRole('button', { name: 'Close Files' }))
  await waitFor(() => {
    expect(document.activeElement).toBe(view.getByRole('button', { name: 'Open a tab' }))
  })
})

it('tracks horizontal overflow edge attributes on .wb-rail', () => {
  const view = render(workbench(LEGACY_LOCAL_HOST, TERMINAL_AND_FILES))
  const rail = view.container.querySelector('.wb-rail') as HTMLElement
  Object.defineProperty(rail, 'clientWidth', { configurable: true, value: 120 })
  Object.defineProperty(rail, 'scrollWidth', { configurable: true, value: 360 })
  Object.defineProperty(rail, 'scrollLeft', { configurable: true, writable: true, value: 0 })
  fireEvent.scroll(rail)
  expect(rail.dataset.scrollLeft).toBeUndefined()
  expect(rail.dataset.scrollRight).toBe('true')
  rail.scrollLeft = 100
  fireEvent.scroll(rail)
  expect(rail.dataset.scrollLeft).toBe('true')
  expect(rail.dataset.scrollRight).toBe('true')
  rail.scrollLeft = 240
  fireEvent.scroll(rail)
  expect(rail.dataset.scrollLeft).toBe('true')
  expect(rail.dataset.scrollRight).toBeUndefined()
})

describe('how wide the panel may be dragged', () => {
  it('leaves the conversation its minimum instead of stopping at half the window', () => {
    expect(workbenchMaxWidth(1920, 248)).toBe(1920 - 248 - CHAT_MIN_WIDTH)
    expect(workbenchMaxWidth(1920, 0)).toBe(1920 - CHAT_MIN_WIDTH)
    // A narrow window (the panel floats over it) keeps half, and never below the minimum.
    expect(workbenchMaxWidth(1000, 248)).toBe(500)
    expect(workbenchMaxWidth(500, 0)).toBe(320)
  })
})
