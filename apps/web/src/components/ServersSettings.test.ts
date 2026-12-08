// @vitest-environment jsdom
import { createElement } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import type { LinkedServer } from '../lib/servers'
import { ServersSettings } from './ServersSettings'

vi.mock('../lib/dialogs', () => ({ confirmDialog: vi.fn(async () => true) }))

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const lab: LinkedServer = { id: 's1', label: 'Lab', url: 'https://lab.example', signIn: true, signedIn: false }

it('adds a server, signs in to it, and tells the app each time', async () => {
  vi.spyOn(api, 'servers').mockResolvedValue({ servers: [] })
  const link = vi.spyOn(api, 'linkServer').mockResolvedValue({ server: lab })
  const signIn = vi.spyOn(api, 'signInServer').mockResolvedValue({ server: { ...lab, signedIn: true, login: 'ada' } })
  const changed = vi.fn()
  const view = render(createElement(ServersSettings, { onChanged: changed }))
  expect(await view.findByText('No servers yet.')).toBeTruthy()

  fireEvent.change(view.getByLabelText('Address'), { target: { value: 'lab.example' } })
  fireEvent.change(view.getByLabelText('Name (optional)'), { target: { value: 'Lab' } })
  fireEvent.click(view.getByRole('button', { name: 'Add server' }))
  await waitFor(() => expect(link).toHaveBeenCalledWith('lab.example', 'Lab'))
  expect(changed).toHaveBeenCalledTimes(1)

  // A server that wants a sign-in asks for it right away.
  const form = await view.findByRole('form', { name: 'Sign in to Lab' })
  expect(form).toBeTruthy()
  fireEvent.change(view.getByLabelText('User name'), { target: { value: 'ada' } })
  fireEvent.change(view.getByLabelText('Password'), { target: { value: 'secret' } })
  fireEvent.click(view.getByRole('button', { name: 'Sign in' }))
  await waitFor(() => expect(signIn).toHaveBeenCalledWith('s1', 'ada', 'secret'))
  expect(await view.findByText(/signed in as ada/)).toBeTruthy()
  expect(changed).toHaveBeenCalledTimes(2)
  expect(view.queryByLabelText('Password')).toBeNull()
})

it('shows a refused sign-in and keeps the form', async () => {
  vi.spyOn(api, 'servers').mockResolvedValue({ servers: [lab] })
  vi.spyOn(api, 'signInServer').mockRejectedValue(new Error('wrong login or password'))
  const view = render(createElement(ServersSettings))
  fireEvent.click(await view.findByRole('button', { name: 'Sign in to Lab' }))
  fireEvent.change(view.getByLabelText('User name'), { target: { value: 'ada' } })
  fireEvent.change(view.getByLabelText('Password'), { target: { value: 'nope' } })
  fireEvent.click(view.getByRole('button', { name: 'Sign in' }))
  expect(await view.findByText('wrong login or password')).toBeTruthy()
  expect(view.getByLabelText('Password')).toBeTruthy()
})

it('signs out of and removes a server', async () => {
  vi.spyOn(api, 'servers').mockResolvedValue({ servers: [{ ...lab, signedIn: true, login: 'ada' }] })
  const signOut = vi.spyOn(api, 'signOutServer').mockResolvedValue({ server: lab })
  const unlink = vi.spyOn(api, 'unlinkServer').mockResolvedValue({ servers: [] })
  const changed = vi.fn()
  const view = render(createElement(ServersSettings, { onChanged: changed }))
  fireEvent.click(await view.findByRole('button', { name: 'Sign out of Lab' }))
  expect(await view.findByText(/signed out/)).toBeTruthy()
  expect(signOut).toHaveBeenCalledWith('s1')
  fireEvent.click(view.getByRole('button', { name: 'Remove Lab' }))
  expect(await view.findByText('No servers yet.')).toBeTruthy()
  expect(unlink).toHaveBeenCalledWith('s1')
  expect(changed).toHaveBeenCalledTimes(2)
})

it('links each server to its own page, for admin and the rest of its app', async () => {
  vi.spyOn(api, 'servers').mockResolvedValue({ servers: [lab] })
  const view = render(createElement(ServersSettings, { onChanged: vi.fn() }))
  const link = await view.findByRole('link', { name: 'Open its own page: Lab' })
  expect(link.getAttribute('href')).toBe('https://lab.example')
  expect(link.getAttribute('target')).toBe('_blank')
  expect(link.textContent).toBe('Open its own page')
})
