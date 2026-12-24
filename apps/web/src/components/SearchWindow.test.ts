// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import type { SessionSummary } from '../lib/types'
import type { WorkspaceLists } from '../lib/work-lists'
import { SearchWindow } from './SearchWindow'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const session = (id: string, title: string, updatedAt: number): SessionSummary =>
  ({ id, title, workspace: '/a', createdAt: updatedAt, updatedAt, eventCount: 1 })
const lists: WorkspaceLists[] = [{
  path: '/a',
  loading: false,
  sessions: [session('s1', 'Fix Safari export', 3), session('s2', 'Benchmark', 2)],
  projects: [{ id: 'p', name: 'Site', coordinatorId: 'c', createdAt: 0, updatedAt: 0,
    threadList: [{ id: 't', label: 'Safari tab crash', state: 'done', working: false, updatedAt: 1 }] }],
}]

it('finds tasks and threads by title, then what was said, and opens the one you pick with Enter', async () => {
  vi.spyOn(api, 'searchSessions').mockResolvedValue({ hits: [{ id: 's2', snippet: 'Safari drops the click' }] })
  const onOpen = vi.fn()
  const onClose = vi.fn()
  const view = render(createElement(SearchWindow, { lists, onClose, onOpen, onNewTask: vi.fn() }))
  const input = view.getByRole('combobox', { name: 'Search tasks, threads and chats' })
  fireEvent.change(input, { target: { value: 'safari' } })
  await waitFor(() => expect(view.getByText('“Safari drops the click”')).toBeTruthy())
  expect(view.getAllByRole('option').map(option => option.querySelector('.search-title')?.textContent)).toEqual([
    'Fix Safari export', 'Safari tab crash', '“Safari drops the click”', 'New task about “safari”',
  ])
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onClose).toHaveBeenCalled()
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ title: 'Safari tab crash', threadId: 't', project: { id: 'p', name: 'Site' } }))
})

it('shows calm empty states and surfaces search failures', async () => {
  const empty = render(createElement(SearchWindow, {
    lists: [{ path: '/a', loading: false, sessions: [], projects: [] }],
    onClose: vi.fn(), onOpen: vi.fn(), onNewTask: vi.fn(),
  }))
  expect(empty.getByText('No recent tasks or threads yet.')).toBeTruthy()
  empty.unmount()

  vi.spyOn(api, 'searchSessions').mockResolvedValueOnce({ hits: [] })
  const none = render(createElement(SearchWindow, { lists, onClose: vi.fn(), onOpen: vi.fn(), onNewTask: vi.fn() }))
  fireEvent.change(none.getByRole('combobox', { name: 'Search tasks, threads and chats' }), { target: { value: 'zzzz' } })
  await waitFor(() => expect(none.getByText('No matching tasks, threads, or chats.')).toBeTruthy())
  none.unmount()

  vi.spyOn(api, 'searchSessions').mockRejectedValueOnce(new Error('offline'))
  const err = render(createElement(SearchWindow, { lists, onClose: vi.fn(), onOpen: vi.fn(), onNewTask: vi.fn() }))
  fireEvent.change(err.getByRole('combobox', { name: 'Search tasks, threads and chats' }), { target: { value: 'zzzz' } })
  await waitFor(() => expect(err.getByText('Couldn’t search chats right now.')).toBeTruthy())
})
