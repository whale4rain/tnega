// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { fromSnapshot } from '../../lib/project-model'
import type { ProjectSnapshot, ThreadRecord } from '../../lib/project-types'
import { SkyPanel } from './Sky'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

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

it('replays an earlier moment without its answers, and Live comes back to now', () => {
  render(createElement(SkyPanel, { state: project(), onAnswer: vi.fn(), onOpenThread: vi.fn(), onOpenFull: vi.fn() }))
  const scrub = screen.getByRole('slider', { name: 'Replay today' })
  fireEvent.change(scrub, { target: { value: '0' } })
  expect(screen.queryByRole('button', { name: 'Stable. Ship' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Back to live$/ }))
  expect(screen.getByRole('button', { name: 'Stable. Ship' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'All skies' })).toBeTruthy()
})
