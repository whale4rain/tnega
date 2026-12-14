import { describe, expect, it } from 'vitest'
import { listThreads } from '../src/project-host.js'

describe('listThreads', () => {
  it('lists top-level threads newest first, without the coordinator', () => {
    const list = listThreads([
      { id: 'coord', label: 'Coordinator', state: 'idle', depth: 0, updatedAt: 9 },
      { id: 'a', label: 'Fix Safari export', state: 'done', depth: 1, updatedAt: 1 },
      { id: 'b', label: 'Redesign board', state: 'working', depth: 1, updatedAt: 5 },
      { id: 'c', label: 'Helper of b', state: 'working', depth: 2, updatedAt: 7 },
    ], 'coord', id => id === 'b')
    expect(list).toEqual([
      { id: 'b', label: 'Redesign board', state: 'working', working: true, updatedAt: 5 },
      { id: 'a', label: 'Fix Safari export', state: 'done', working: false, updatedAt: 1 },
    ])
  })

  it('falls back to a plain label and time when a stored record lacks them', () => {
    expect(listThreads([{ id: 'x', state: 'idle' }], 'coord')).toEqual([{ id: 'x', label: 'Thread', state: 'idle', working: false, updatedAt: 0 }])
  })
})
