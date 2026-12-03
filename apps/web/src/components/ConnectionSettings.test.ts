// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { desktopConnections, type ConnectionState, type ConnectionsBridge } from '../lib/desktop-connections'
import { ConnectionSettings } from './ConnectionSettings'

vi.mock('../lib/dialogs', () => ({ confirmDialog: vi.fn(async () => true) }))

afterEach(() => { cleanup(); vi.restoreAllMocks(); Reflect.deleteProperty(globalThis, 'tnegaDesktop') })

const TEAM = { id: 's1', label: 'Team', url: 'https://tnega.example.com' }

function bridge(initial: ConnectionState): ConnectionsBridge & { use: ReturnType<typeof vi.fn>; add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> } {
  let state = initial
  return {
    page: 'local',
    state: vi.fn(async () => state),
    use: vi.fn(async (id: string) => { state = { ...state, active: id }; return { state } }),
    add: vi.fn(async (label: string, url: string) => {
      const server = { id: 's2', label: label || 'new.example.com', url }
      state = { ...state, servers: [...state.servers, server] }
      return { state, id: server.id }
    }),
    remove: vi.fn(async (id: string) => { state = { active: state.active === id ? 'local' : state.active, servers: state.servers.filter(server => server.id !== id) }; return state }),
  }
}

it('shows this computer as connected and switches the app to a saved server when it is chosen', async () => {
  const connections = bridge({ active: 'local', servers: [TEAM] })
  const view = render(createElement(ConnectionSettings, { connections }))
  const local = await view.findByRole('radio', { name: 'This computer, connected' })
  expect(local.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(view.getByRole('radio', { name: 'Connect to Team' }))
  await waitFor(() => expect(connections.use).toHaveBeenCalledWith('s1'))
  expect((await view.findByRole('radio', { name: 'Team, connected' })).getAttribute('aria-checked')).toBe('true')
  expect(view.getByRole('radio', { name: 'Connect to This computer' }).getAttribute('aria-checked')).toBe('false')
})

it('keeps this computer active and reports the error when a saved server is unreachable', async () => {
  const connections = bridge({ active: 'local', servers: [TEAM] })
  connections.use.mockResolvedValueOnce({ error: 'Could not reach https://tnega.example.com: timed out' })
  const view = render(createElement(ConnectionSettings, { connections }))
  fireEvent.click(await view.findByRole('radio', { name: 'Connect to Team' }))
  expect((await view.findByRole('alert')).textContent).toContain('timed out')
  expect(view.getByRole('radio', { name: 'This computer, connected' }).getAttribute('aria-checked')).toBe('true')
})

it('adds a server and connects to it, and says why when the address is refused', async () => {
  const connections = bridge({ active: 'local', servers: [] })
  connections.add.mockResolvedValueOnce({ error: 'http://tnega.example.com: use https://' })
  const view = render(createElement(ConnectionSettings, { connections }))
  const address = await view.findByRole('textbox', { name: 'Address' })
  fireEvent.change(address, { target: { value: 'http://tnega.example.com' } })
  fireEvent.click(view.getByRole('button', { name: 'Add and connect' }))
  expect((await view.findByRole('alert')).textContent).toContain('use https://')
  expect(connections.use).not.toHaveBeenCalled()

  fireEvent.change(address, { target: { value: 'https://new.example.com' } })
  fireEvent.click(view.getByRole('button', { name: 'Add and connect' }))
  await waitFor(() => expect(connections.use).toHaveBeenCalledWith('s2'))
  expect(connections.add).toHaveBeenLastCalledWith('', 'https://new.example.com')
})

it('forgets a server after asking', async () => {
  const connections = bridge({ active: 's1', servers: [TEAM] })
  const view = render(createElement(ConnectionSettings, { connections }))
  fireEvent.click(await view.findByRole('button', { name: 'Forget Team' }))
  await waitFor(() => expect(connections.remove).toHaveBeenCalledWith('s1'))
  await waitFor(() => expect(view.queryByText('Team')).toBeNull())
})

it('finds the bridge only in the desktop app, and knows a server page from this computer’s', async () => {
  expect(desktopConnections()).toBeUndefined()
  const raw = { state: vi.fn(async () => ({ active: 's1', servers: [TEAM], error: 'unreachable' })), add: vi.fn(), remove: vi.fn(), use: vi.fn() }
  Reflect.set(globalThis, 'tnegaDesktop', { connection: 'server', connections: raw })
  const found = desktopConnections()
  expect(found?.page).toBe('server')
  await expect(found?.state()).resolves.toEqual({ active: 's1', servers: [TEAM], error: 'unreachable' })
})
