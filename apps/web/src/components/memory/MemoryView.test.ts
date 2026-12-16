// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { memoryApi, memoryWhen, type MemoryScopeView } from '../../lib/memory-api'
import { MemoryView } from './MemoryView'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const scopes: MemoryScopeView[] = [
  {
    scope: 'workspace',
    core: 'Goal: finish the frontend rebuild.',
    files: [
      { path: 'conventions.md', description: 'Read before running tests or preparing a PR', updated: '2026-12-15', unverified: true, size: 120 },
      { path: 'release.md', description: 'Read before tagging', updated: '2026-12-09', size: 80 },
    ],
  },
  { scope: 'user', core: 'Prefers short replies.', files: [] },
]

const change = { at: '2026-12-15T10:00:00.000Z', by: 'dream', op: 'edit' as const, path: 'conventions.md', before: 'a', after: 'b', restorable: true }

function mockApi() {
  vi.spyOn(memoryApi, 'scopes').mockResolvedValue({ scopes })
  vi.spyOn(memoryApi, 'history').mockResolvedValue({ entries: [change] })
  vi.spyOn(memoryApi, 'file').mockResolvedValue({ scope: 'workspace', path: 'conventions.md', text: '', description: 'Read before running tests or preparing a PR', body: '- CI is paused.', unverified: true })
  return {
    save: vi.spyOn(memoryApi, 'save').mockResolvedValue({ ok: true }),
    restore: vi.spyOn(memoryApi, 'restore').mockResolvedValue({ ok: true }),
  }
}

it('shows the core with how full it is, the files read when needed, and the latest changes', async () => {
  const { restore } = mockApi()
  const view = render(createElement(MemoryView, { workspace: '/repo', visible: true }))
  expect(await view.findByText('Goal: finish the frontend rebuild.')).toBeTruthy()
  expect(view.getByText(/^34 \/ 3,000$/)).toBeTruthy()
  expect(view.getByText('Read when needed · 2')).toBeTruthy()
  expect(view.getByRole('button', { name: 'Open conventions.md, not checked' })).toBeTruthy()
  expect(await view.findByText('Dreaming')).toBeTruthy()
  fireEvent.click(await view.findByRole('button', { name: 'Undo: Dreaming edited conventions.md' }))
  await waitFor(() => expect(restore).toHaveBeenCalledWith('/repo', 'workspace', 'conventions.md', change.at))

  // You is the other scope.
  fireEvent.click(view.getByRole('radio', { name: 'You' }))
  expect(view.getByText('Prefers short replies.')).toBeTruthy()
  expect(view.getByRole('radio', { name: 'You' }).getAttribute('aria-checked')).toBe('true')
})

it('opens a file nobody confirmed, and Keep vouches for it', async () => {
  const { save } = mockApi()
  const view = render(createElement(MemoryView, { workspace: '/repo', visible: true }))
  fireEvent.click(await view.findByRole('button', { name: 'Open conventions.md, not checked' }))
  expect(await view.findByText('CI is paused.')).toBeTruthy()
  expect(view.getByRole('note').textContent).toContain('Nobody has confirmed it.')
  fireEvent.click(view.getByRole('button', { name: 'Keep' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith('/repo', 'workspace', 'conventions.md', '- CI is paused.', 'Read before running tests or preparing a PR'))
  // The crumb goes back to the list.
  fireEvent.click(view.getByRole('button', { name: 'Workspace memory' }))
  expect(await view.findByText('Read when needed · 2')).toBeTruthy()
})

it('edits a file and saves its description and text', async () => {
  const { save } = mockApi()
  const view = render(createElement(MemoryView, { workspace: '/repo', visible: true }))
  fireEvent.click(await view.findByRole('button', { name: 'Open conventions.md, not checked' }))
  fireEvent.click(await view.findByRole('button', { name: 'Edit' }))
  fireEvent.change(view.getByLabelText('Text'), { target: { value: '- Run tests locally.' } })
  fireEvent.click(view.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith('/repo', 'workspace', 'conventions.md', '- Run tests locally.', 'Read before running tests or preparing a PR'))
})

it('says when in the sidebar’s short words', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z')
  expect(memoryWhen('2026-12-15T10:00:00.000Z', now)).toBe('2h')
  expect(memoryWhen('2026-12-15T11:58:00.000Z', now)).toBe('2m')
  expect(memoryWhen('2026-12-09', now)).toBe('12-09')
  expect(memoryWhen(undefined, now)).toBe('')
})
