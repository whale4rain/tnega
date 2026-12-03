// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, ApiError } from '../lib/api'
import { AuthGate } from './AuthGate'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  Reflect.deleteProperty(globalThis, 'tnegaDesktop')
  history.replaceState(null, '', '/')
})

function stubDesktop(page: 'local' | 'server') {
  const use = vi.fn(async (id: string) => ({ state: { active: id, servers: [] } }))
  Reflect.set(globalThis, 'tnegaDesktop', {
    connection: page,
    connections: { state: vi.fn(async () => ({ active: page === 'server' ? 's1' : 'local', servers: [] })), add: vi.fn(), remove: vi.fn(), use },
  })
  return use
}

it('renders the connecting splash on desktop local page and lets the user cancel back to this computer', async () => {
  const use = stubDesktop('local')
  const session = vi.spyOn(api, 'authSession')
  history.replaceState(null, '', '/?connecting=Team%20server')

  const view = render(createElement(AuthGate, null, createElement('p', null, 'the app')))
  expect(view.getByRole('heading', { name: 'Connecting to Team server…' })).toBeTruthy()
  expect(session).not.toHaveBeenCalled()

  fireEvent.click(view.getByRole('button', { name: 'Back to this computer' }))
  await waitFor(() => expect(use).toHaveBeenCalledWith('local'))
})

it('shows Back to this computer immediately when a remote server fails auth check with 502 or network error', async () => {
  const use = stubDesktop('server')
  vi.spyOn(api, 'authSession').mockRejectedValue(new ApiError(502, 'Bad Gateway'))

  const view = render(createElement(AuthGate, null, createElement('p', null, 'the app')))
  expect(await view.findByRole('heading', { name: "Can't reach the tnega server" })).toBeTruthy()
  expect(view.getByText('Bad Gateway')).toBeTruthy()

  fireEvent.click(view.getByRole('button', { name: 'Back to this computer' }))
  await waitFor(() => expect(use).toHaveBeenCalledWith('local'))
})

it('offers Back to this computer while waiting on a slow remote server page', async () => {
  const use = stubDesktop('server')
  vi.spyOn(api, 'authSession').mockImplementation(() => new Promise(() => {}))

  const view = render(createElement(AuthGate, null, createElement('p', null, 'the app')))
  const button = view.getByRole('button', { name: 'Back to this computer' })
  fireEvent.click(button)
  await waitFor(() => expect(use).toHaveBeenCalledWith('local'))
})
