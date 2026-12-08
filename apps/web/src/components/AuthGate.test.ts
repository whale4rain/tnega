// @vitest-environment jsdom
import { createElement } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, ApiError } from '../lib/api'
import { AuthGate } from './AuthGate'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
  history.replaceState(null, '', '/')
})

it('goes straight to the app on a local host, which has no sign-in', async () => {
  vi.spyOn(api, 'authSession').mockRejectedValue(new ApiError(404, 'Not found'))
  vi.spyOn(api, 'info').mockRejectedValue(new ApiError(404, 'Not found'))
  const view = render(createElement(AuthGate, null, createElement('p', null, 'the app')))
  expect(await view.findByText('the app')).toBeTruthy()
})

it('asks to sign in when the server answers 401', async () => {
  vi.spyOn(api, 'authSession').mockRejectedValue(new ApiError(401, 'Sign in'))
  const view = render(createElement(AuthGate, null, createElement('p', null, 'the app')))
  expect(await view.findByRole('heading', { name: 'Sign in to tnega' })).toBeTruthy()
})

it('says the server is unreachable when it does not answer in time, and offers no switch elsewhere', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'authSession').mockImplementation(signal => new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
  }))
  const view = render(createElement(AuthGate, null, createElement('p', null, 'the app')))
  await act(async () => { await vi.advanceTimersByTimeAsync(8_100) })
  expect(view.getByRole('heading', { name: "Can't reach the tnega server" })).toBeTruthy()
  expect(view.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(view.queryByRole('button', { name: 'Back to this computer' })).toBeNull()
})
