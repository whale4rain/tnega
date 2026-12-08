// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { SignIn } from './SignIn'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('signs in with the login and password, then hands back', async () => {
  const signIn = vi.spyOn(api, 'signIn').mockResolvedValue(undefined as never)
  const onSignedIn = vi.fn()
  const view = render(createElement(SignIn, { onSignedIn }))
  fireEvent.change(view.getByLabelText('Login'), { target: { value: 'ada' } })
  fireEvent.change(view.getByLabelText('Password'), { target: { value: 'secret-pass' } })
  fireEvent.click(view.getByRole('button', { name: 'Sign in' }))
  await waitFor(() => expect(onSignedIn).toHaveBeenCalled())
  expect(signIn.mock.calls[0]?.slice(0, 2)).toEqual(['ada', 'secret-pass'])
})

it('offers no switch to another tnega: the page is the server it signs in to', () => {
  const view = render(createElement(SignIn, { onSignedIn: vi.fn() }))
  expect(view.queryByRole('button', { name: 'Back to this computer' })).toBeNull()
})
