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
  it('carries the open decision a thread asks, and what it does only while it works or after it failed', () => {
    const list = listThreads([
      { id: 'ask', label: 'Release', state: 'idle', depth: 1, updatedAt: 3 },
      { id: 'run', label: 'Board', state: 'working', depth: 1, updatedAt: 2, detail: 'Editing board.tsx\nand more' },
      { id: 'done', label: 'Done', state: 'done', depth: 1, updatedAt: 1, detail: 'A long final report' },
    ], 'coord', id => id === 'run', new Map([['ask', 'Beta or stable?']]))
    expect(list).toEqual([
      { id: 'ask', label: 'Release', state: 'idle', working: false, updatedAt: 3, asking: 'Beta or stable?' },
      { id: 'run', label: 'Board', state: 'working', working: true, updatedAt: 2, detail: 'Editing board.tsx' },
      { id: 'done', label: 'Done', state: 'done', working: false, updatedAt: 1 },
    ])
  })
})
