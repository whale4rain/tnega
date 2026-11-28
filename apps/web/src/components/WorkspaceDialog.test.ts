// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { AccountContext } from '../lib/account'
import { HostContext, LEGACY_LOCAL_HOST, type Host } from '../lib/host'
import type { AuthSession } from '../lib/types'
import { depthBelow, withoutTrailingSlash, WorkspaceDialog } from './WorkspaceDialog'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const SERVER: Host = { server: true, features: { folderPicker: false, folderList: true, terminal: false, browser: false, signIn: true } }
const MEMBER: AuthSession = {
  account: { id: 'a1', login: 'mia', name: 'Mia', role: 'member', disabled: false, createdAt: '2026-11-01T00:00:00Z' },
  workspace: '/srv/members/mia',
}

function wrap(host: Host, session: AuthSession | undefined, child: ReactNode) {
  return createElement(AccountContext.Provider, { value: session }, createElement(HostContext.Provider, { value: host }, child))
}

it('on a server, browses the server’s folders instead of opening a folder dialog, and opens a new folder', async () => {
  const picker = vi.spyOn(api, 'pickFolder')
  const folders = vi.spyOn(api, 'folders').mockImplementation(async path => path === '/srv/members/mia'
    ? { path, parent: '/srv/members', folders: [{ name: 'notes', path: '/srv/members/mia/notes' }] }
    : { path: path ?? '/', parent: '/srv/members/mia', folders: [] })
  const create = vi.spyOn(api, 'createFolder').mockResolvedValue({ path: '/srv/members/mia/app' })
  vi.spyOn(api, 'workspaces').mockResolvedValue({ workspaces: ['/srv/members/mia', '/srv/members/mia/app', '/srv/members/mia/notes'], defaultWorkspace: '/srv/members/mia' })
  const add = vi.spyOn(api, 'addWorkspace')
  const onAdded = vi.fn()
  const view = render(wrap(SERVER, MEMBER, createElement(WorkspaceDialog, { onClose: vi.fn(), onAdded })))

  expect(view.getByRole('dialog', { name: 'Open a folder on the server' })).toBeTruthy()
  expect(await view.findByRole('button', { name: 'Open folder notes' })).toBeTruthy()
  expect(view.queryByRole('button', { name: 'Browse for a folder' })).toBeNull()
  // A member cannot go above their own folder.
  expect(view.getByRole('button', { name: 'Up one folder' })).toHaveProperty('disabled', true)

  fireEvent.click(view.getByRole('button', { name: 'New folder' }))
  fireEvent.change(view.getByRole('textbox', { name: 'New folder name' }), { target: { value: 'app' } })
  fireEvent.click(view.getByRole('button', { name: 'Make folder' }))
  await waitFor(() => expect(create).toHaveBeenCalledWith('/srv/members/mia', 'app'))
  await waitFor(() => expect(folders).toHaveBeenLastCalledWith('/srv/members/mia/app', undefined))
  await waitFor(() => expect(view.getByRole('textbox', { name: 'Folder path' })).toHaveProperty('value', '/srv/members/mia/app'))
  // A folder inside their own is as deep as a member's workspaces go: nothing further to step into or make.
  expect(await view.findByText(/the folders inside it are part of it/)).toBeTruthy()
  expect(view.getByRole('button', { name: 'New folder' })).toHaveProperty('disabled', true)
  // A trailing slash is the same folder.
  fireEvent.change(view.getByRole('textbox', { name: 'Folder path' }), { target: { value: '/srv/members/mia/app/' } })

  fireEvent.click(view.getByRole('button', { name: 'Open' }))
  // A member's folders come from the server's list; the app's own list is the owner's.
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith('/srv/members/mia/app', ['/srv/members/mia', '/srv/members/mia/app', '/srv/members/mia/notes']))
  expect(add).not.toHaveBeenCalled()
  expect(picker).not.toHaveBeenCalled()
})

it('on this computer, keeps the folder dialog and adds the folder to the app', async () => {
  const folders = vi.spyOn(api, 'folders')
  vi.spyOn(api, 'pickFolder').mockResolvedValue('/home/me/code')
  const add = vi.spyOn(api, 'addWorkspace').mockResolvedValue({ path: '/home/me/code', workspaces: ['/home/me/code'] })
  const onAdded = vi.fn()
  const view = render(wrap(LEGACY_LOCAL_HOST, undefined, createElement(WorkspaceDialog, { onClose: vi.fn(), onAdded })))
  expect(view.getByRole('dialog', { name: 'Open a workspace' })).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Browse for a folder' }))
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith('/home/me/code', ['/home/me/code']))
  expect(add).toHaveBeenCalledWith('/home/me/code')
  expect(folders).not.toHaveBeenCalled()
})

it('counts folders below a root and drops trailing slashes', () => {
  expect(withoutTrailingSlash('/a/b/')).toBe('/a/b')
  expect(withoutTrailingSlash('/')).toBe('/')
  expect(depthBelow('/srv/mia', '/srv/mia/')).toBe(0)
  expect(depthBelow('/srv/mia', '/srv/mia/app')).toBe(1)
  expect(depthBelow('C:\\work\\mia', 'C:\\work\\mia\\app\\src')).toBe(2)
})
