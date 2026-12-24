// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { fromSnapshot } from '../../lib/project-model'
import type { ProjectSnapshot, ThreadRecord } from '../../lib/project-types'
import { FRESH_MS } from '../../lib/sky'
import { SkyPanel } from './Sky'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const COORD = 'coord'
const now = Date.now()

function thread(id: string, patch: Partial<ThreadRecord> = {}): ThreadRecord {
  return { id, projectId: 'p', parentId: COORD, label: `Thread ${id}`, goal: 'do it', state: 'working', depth: 1, permission: 'workspace-write', createdAt: now - 60_000, updatedAt: now - 1000, ...patch }
}

function project() {
  const snapshot: ProjectSnapshot = {
    project: { id: 'p', name: 'Launch', coordinatorId: COORD, createdAt: 1, updatedAt: 1 },
    coordinatorId: COORD,
    cursor: 0,
    threads: [thread(COORD, { parentId: undefined, depth: 0, state: 'idle' }), thread('ask', { state: 'waiting' }), thread('run')],
    messages: [],
    inboxMessages: [],
    memory: [],
    library: { artifacts: [], resources: [] },
    decisions: [{ id: 'd1', askedBy: COORD, threadId: 'ask', question: 'Beta or stable?', options: [{ label: 'Beta', consequence: 'Preview' }, { label: 'Stable', consequence: 'Ship' }], recommended: 0, state: 'open', createdAt: now - 2000 }],
  }
  return fromSnapshot(snapshot)
}

it('shows each thread as a cloud, answers a decision from the sky, and opens a thread', () => {
  const onAnswer = vi.fn()
  const onOpenThread = vi.fn()
  render(createElement(SkyPanel, { state: project(), onAnswer, onOpenThread }))
  expect(screen.getByRole('group', { name: 'Project sky: 1 needs you · 1 working' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Stable. Ship' }))
  expect(onAnswer).toHaveBeenCalledWith('d1', 1)
  fireEvent.click(screen.getByRole('button', { name: /^Open thread Thread run, (thinking|working)/ }))
  expect(onOpenThread).toHaveBeenCalledWith('run')
})

it('offers All skies when the app can show them', () => {
  const onOpenFull = vi.fn()
  render(createElement(SkyPanel, { state: project(), onAnswer: vi.fn(), onOpenThread: vi.fn(), onOpenFull }))
  fireEvent.click(screen.getByRole('button', { name: 'All skies' }))
  expect(onOpenFull).toHaveBeenCalled()
})

it('pauses the live clock while the tab is hidden and refreshes immediately when visible', () => {
  vi.useFakeTimers()
  const base = Date.now()
  vi.setSystemTime(base)
  let hidden = true
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden)
  const snapshot: ProjectSnapshot = {
    project: { id: 'p', name: 'Launch', coordinatorId: COORD, createdAt: 1, updatedAt: 1 },
    coordinatorId: COORD,
    cursor: 0,
    threads: [
      thread(COORD, { parentId: undefined, depth: 0, state: 'idle' }),
      thread('fin', { state: 'done', updatedAt: base - FRESH_MS + 500 }),
    ],
    messages: [],
    inboxMessages: [],
    memory: [],
    library: { artifacts: [], resources: [] },
  }
  const view = render(createElement(SkyPanel, { state: fromSnapshot(snapshot), onAnswer: vi.fn(), onOpenThread: vi.fn() }))
  expect(view.container.querySelector('.sky-arc')).toBeTruthy()
  expect(vi.getTimerCount()).toBe(0)

  act(() => { vi.advanceTimersByTime(2000) })
  expect(view.container.querySelector('.sky-arc')).toBeTruthy()

  hidden = false
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(view.container.querySelector('.sky-arc')).toBeNull()
  expect(vi.getTimerCount()).toBe(1)

  hidden = true
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(vi.getTimerCount()).toBe(0)
})
