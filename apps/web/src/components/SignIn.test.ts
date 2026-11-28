// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SignIn } from './SignIn'

afterEach(() => { cleanup(); Reflect.deleteProperty(globalThis, 'tnegaDesktop') })

function desktop(page: 'local' | 'server') {
  const use = vi.fn(async (id: string) => ({ state: { active: id, servers: [] } }))
  Reflect.set(globalThis, 'tnegaDesktop', {
    connection: page,
    connections: { state: vi.fn(async () => ({ active: 's1', servers: [] })), add: vi.fn(), remove: vi.fn(), use },
  })
  return use
}

it('in the desktop app on a server it cannot sign in to, goes back to this computer', async () => {
  const use = desktop('server')
  const view = render(createElement(SignIn, { onSignedIn: vi.fn() }))
  fireEvent.click(view.getByRole('button', { name: 'Back to this computer' }))
  await waitFor(() => expect(use).toHaveBeenCalledWith('local'))
})

it('offers no way back in a browser, where the server is the address itself', () => {
  const view = render(createElement(SignIn, { onSignedIn: vi.fn() }))
  expect(view.queryByRole('button', { name: 'Back to this computer' })).toBeNull()
})
