import { describe, expect, it } from 'vitest'
import { fromSnapshot } from './project-model'
import type { BoxEnvelope, ProjectSnapshot, ThreadRecord, UserDecision } from './project-types'
import { DROP_MS, projectSky, skyMoments, skySummary } from './sky'

const COORD = 'coord'
const now = new Date(2026, 11, 24, 15, 0, 0).getTime()
const min = 60_000

function thread(id: string, patch: Partial<ThreadRecord> = {}): ThreadRecord {
  return { id, projectId: 'p', parentId: COORD, label: `Thread ${id}`, goal: `Goal of ${id}`, state: 'idle', depth: 1, permission: 'workspace-write', createdAt: now - 60 * min, updatedAt: now - min, ...patch }
}

function envelope(id: string, from: string, to: string, kind: BoxEnvelope['kind'], text: string, createdAt: number): BoxEnvelope {
  return { messageId: id, projectId: 'p', sender: { kind: 'agent', id: from }, recipients: [{ kind: 'agent', id: to }], placement: { kind: 'main' }, kind, text, refs: [], createdAt }
}

function state(threads: ThreadRecord[], patch: Partial<ProjectSnapshot> = {}) {
  const snapshot: ProjectSnapshot = {
    project: { id: 'p', name: 'Launch', coordinatorId: COORD, createdAt: 1, updatedAt: 1 },
    coordinatorId: COORD,
    cursor: 0,
    threads: [thread(COORD, { parentId: undefined, depth: 0, label: 'Launch', state: 'idle' }), ...threads],
    messages: [],
    inboxMessages: [],
    memory: [],
    library: { artifacts: [], resources: [] },
    ...patch,
  }
  return fromSnapshot(snapshot)
}

const decision: UserDecision = { id: 'd1', askedBy: COORD, threadId: 'ask', question: 'Beta or stable?', options: [{ label: 'Beta', consequence: 'Preview' }, { label: 'Stable', consequence: 'Ship' }], recommended: 0, state: 'open', createdAt: now - 2 * min }

describe('projectSky', () => {
  it('gives each thread one weather, needs-you first, and puts what ended today below', () => {
    const sky = projectSky(state([
      thread('run', { state: 'working', checklist: [{ title: 'Write tests', status: 'active' }] }),
      thread('ask', { state: 'working' }),
      thread('think', { state: 'working' }),
      thread('boss', { state: 'working', checklist: [{ title: 'Split work', status: 'active' }] }),
      thread('helper', { parentId: 'boss', depth: 2, state: 'working', createdAt: now - 10 * min }),
      thread('fin', { state: 'done', updatedAt: now - 2 * min }),
      thread('boom', { state: 'failed', detail: 'Build broke', updatedAt: now - 30 * min }),
      thread('old', { state: 'done', updatedAt: now - 2 * 86_400_000 }),
    ], { decisions: [decision] }), now)
    expect(sky.lanes.map(cloud => [cloud.id, cloud.weather])).toEqual([
      ['ask', 'needs'], ['run', 'working'], ['think', 'thinking'], ['boss', 'busy'],
    ])
    expect(sky.lanes[0]?.decision?.id).toBe('d1')
    expect(sky.lanes.find(cloud => cloud.id === 'boss')?.helpers).toBe(1)
    // Helpers are puffs beside their thread, never clouds of their own.
    expect(sky.lanes.some(cloud => cloud.id === 'helper')).toBe(false)
    expect(sky.earlier.map(cloud => [cloud.id, cloud.weather, cloud.fresh])).toEqual([['fin', 'done', true], ['boom', 'failed', false]])
    expect(sky.earlier[1]?.line).toBe('Failed · Build broke')
    expect(skySummary(sky)).toBe('1 needs you · 1 failed · 3 working')
  })

  it('lets a helper that just started rise as a puff', () => {
    const sky = projectSky(state([
      thread('lead', { state: 'working' }),
      thread('new', { parentId: 'lead', depth: 2, state: 'working', createdAt: now - 3000 }),
    ]), now)
    expect(sky.lanes[0]?.weather).toBe('spawning')
  })

  it('sends a drop down the wind for a message from the coordinator, and up for a report, while it is fresh', () => {
    const sky = projectSky(state([thread('a', { state: 'working' }), thread('b', { state: 'working' })], {
      agentMessages: [
        envelope('down', COORD, 'a', 'dispatch', 'Go', now - 1000),
        envelope('stale', COORD, 'b', 'dispatch', 'Old', now - DROP_MS - 1000),
      ],
      inboxMessages: [envelope('up', 'b', COORD, 'progress', 'Half done', now - 2000)],
    }), now)
    expect(sky.drops.map(drop => [drop.id, drop.threadId, drop.down])).toEqual([['up', 'b', false], ['down', 'a', true]])
  })

  it('replays a moment from what threads had reported by then', () => {
    const project = state([
      thread('a', { state: 'done', createdAt: now - 50 * min, updatedAt: now - 10 * min }),
      thread('late', { state: 'working', createdAt: now - 5 * min }),
    ], {
      inboxMessages: [
        envelope('r1', 'a', COORD, 'request', 'Which port?', now - 40 * min),
        envelope('r2', 'a', COORD, 'complete', 'Shipped', now - 10 * min),
      ],
    })
    const before = projectSky(project, now, now - 45 * min)
    expect(before.lanes.map(cloud => [cloud.id, cloud.weather, cloud.line])).toEqual([['a', 'working', 'Goal of a']])
    const asked = projectSky(project, now, now - 30 * min)
    expect(asked.lanes.map(cloud => [cloud.id, cloud.weather, cloud.line])).toEqual([['a', 'needs', 'Which port?']])
    // A replayed moment never offers today's answers, and threads not started yet are not there.
    expect(asked.lanes[0]?.decision).toBeUndefined()
    expect(asked.made).toEqual([])
    expect(skyMoments(project, now)).toEqual([now - 50 * min, now - 40 * min, now - 10 * min, now - 5 * min, now - min])
  })

  it('shows routines due in the next day as queued clouds, and today\'s pull requests as made', () => {
    const sky = projectSky(state([thread('pr', { state: 'done', updatedAt: now - 5 * min })], {
      routines: [{ kind: 'routine', id: 'nightly', seq: 1, version: 1, author: COORD, source: {}, createdAt: 1, updatedAt: 1, deleted: false,
        data: { title: 'Nightly run', prompt: 'go', schedule: { kind: 'daily', time: '02:00' }, enabled: true, nextRunAt: now + 3 * 3600_000 } }],
      library: { artifacts: [], resources: [{ kind: 'resource', id: 'r', seq: 1, version: 1, author: 'pr', source: {}, createdAt: now - 5 * min, updatedAt: now - 5 * min, deleted: false,
        data: { title: 'Fix it', uri: 'https://example.com/pull/7', git: { kind: 'pull-request', status: 'opened', number: 7 } } }] },
    }), now)
    expect(sky.earlier.map(cloud => [cloud.label, cloud.weather])).toEqual([['Thread pr', 'done'], ['Nightly run', 'queued']])
    expect(sky.earlier[0]?.line).toBe('Done · PR #7')
    expect(sky.made).toEqual([{ id: 'r', title: 'PR #7', line: 'Thread pr', uri: 'https://example.com/pull/7' }])
    expect(skySummary(sky)).toBe('all clear')
    expect(sky.coordinator.line).toBe('All clear')
  })

  it('puts a decision about no thread on the coordinator', () => {
    const loose: UserDecision = { id: 'd2', askedBy: COORD, question: 'Beta or stable?', options: decision.options, recommended: 0, state: 'open', createdAt: now - min }
    const sky = projectSky(state([], { decisions: [loose] }), now)
    expect(sky.coordinator).toMatchObject({ weather: 'needs', line: 'Beta or stable?' })
    expect(sky.counts.needs).toBe(1)
  })
})
