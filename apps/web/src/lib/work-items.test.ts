import { expect, it } from 'vitest'
import type { ProjectRecord } from './project-types'
import type { SessionSummary } from './types'
import { allWork, homeGroups, shortTime } from './work-items'

const now = new Date(2026, 11, 14, 15, 0).getTime()
const minute = 60_000
const session = (id: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, title: id, workspace: '/a', createdAt: updatedAt, updatedAt, eventCount: 1, ...extra })

it('groups Home into what needs you (oldest first), what runs, and what finished today', () => {
  const project: ProjectRecord = {
    id: 'p', name: 'Site', coordinatorId: 'c', createdAt: 0, updatedAt: 0,
    threadList: [
      { id: 'ask', label: 'Release', state: 'idle', working: false, updatedAt: now - 2 * minute, asking: 'Beta or stable?' },
      { id: 'parent', label: 'Waits on its parent', state: 'waiting', working: false, updatedAt: now - 3 * minute },
      { id: 'run', label: 'Board', state: 'working', working: true, updatedAt: now - minute, detail: 'Editing board.tsx' },
      { id: 'old', label: 'Old', state: 'done', working: false, updatedAt: now - 30 * 60 * minute },
    ],
  }
  const items = allWork([{ path: '/a', projects: [project], sessions: [
    session('yours', now - 9 * minute, { waiting: true }),
    session('done', now - 5 * minute),
    session('doc', now - 4 * minute, { agentType: 'work' }),
  ] }], 'coding')
  const groups = homeGroups(items, now)
  expect(groups.needsYou.map(item => item.title)).toEqual(['yours', 'Release'])
  expect(groups.needsYou[1]?.detail).toBe('Beta or stable?')
  expect(groups.running.map(item => item.title)).toEqual(['Board'])
  // Yesterday's thread and the other kind's task are not on today's list.
  // A thread waiting on its parent agent does not wait on you.
  expect(groups.doneToday.map(item => item.title)).toEqual(['Waits on its parent', 'done'])
})

it('counts a stopped thread and a decision the project chat asks as needing you', () => {
  const project: ProjectRecord = {
    id: 'p', name: 'Site', coordinatorId: 'c', createdAt: 0, updatedAt: now,
    threads: { waiting: 2, failed: 1, working: 0 },
    threadList: [
      { id: 'ask', label: 'Release', state: 'idle', working: false, updatedAt: now, asking: 'Beta or stable?' },
      { id: 'bad', label: 'Safari', state: 'failed', working: false, updatedAt: now, detail: 'a test keeps failing' },
    ],
  }
  const needs = homeGroups(allWork([{ path: '/a', projects: [project], sessions: [] }]), now).needsYou
  expect(needs.map(item => [item.title, item.detail])).toEqual([
    ['Site chat', 'Asks you to decide'],
    ['Release', 'Beta or stable?'],
    ['Safari', 'Stopped: a test keeps failing'],
  ])
})

it('leaves archived projects out', () => {
  const project: ProjectRecord = { id: 'p', name: 'Old', coordinatorId: 'c', createdAt: 0, updatedAt: 0, archived: true,
    threadList: [{ id: 't', label: 'T', state: 'waiting', working: false, updatedAt: now }] }
  expect(allWork([{ path: '/a', projects: [project], sessions: [] }])).toEqual([])
})

it('writes a quiet row\'s time short', () => {
  expect(shortTime(now - 20_000, now)).toBe('now')
  expect(shortTime(now - 5 * minute, now)).toBe('5m')
  expect(shortTime(now - 3 * 60 * minute, now)).toBe('3h')
  expect(shortTime(now - 2 * 24 * 60 * minute, now)).toBe(new Date(now - 2 * 24 * 60 * minute).toLocaleDateString('en-US', { weekday: 'short' }))
  expect(shortTime(new Date(2026, 9, 3).getTime(), now)).toBe('Oct 3')
})
