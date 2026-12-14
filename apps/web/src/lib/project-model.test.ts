import { describe, expect, it } from 'vitest'
import { type BoardColumn, artifactsFor, awayDigest, board, reactionKey, reactionsOf, boardFeed, exchangeMessages, fromSnapshot, greeting, isUnread, latestReport, mainTimeline, projectWeather, reduceProject, threadActivity, threadState, threadStatusLine, today } from './project-model'
import type { BoxEnvelope, ProjectSnapshot, ThreadRecord } from './project-types'

const COORD = 'c0000000-0000-4000-8000-000000000000'
const T1 = 't1000000-0000-4000-8000-000000000000'
const T2 = 't2000000-0000-4000-8000-000000000000'

let clock = 1000
function envelope(partial: Partial<BoxEnvelope> & Pick<BoxEnvelope, 'kind' | 'sender'>): BoxEnvelope {
  clock += 1
  return {
    messageId: `m${clock}`,
    projectId: 'p',
    recipients: [{ kind: 'user', id: 'user' }],
    placement: { kind: 'main' },
    text: '',
    refs: [],
    createdAt: clock,
    ...partial,
  }
}

function thread(id: string, patch: Partial<ThreadRecord> = {}): ThreadRecord {
  return { id, projectId: 'p', parentId: COORD, label: id.slice(0, 2), goal: 'do it', state: 'idle', depth: 1, permission: 'workspace-write', createdAt: 1, updatedAt: 1, ...patch }
}

function snapshot(partial: Partial<ProjectSnapshot> = {}): ProjectSnapshot {
  return {
    project: { id: 'p', name: 'Launch', coordinatorId: COORD, createdAt: 1, updatedAt: 1 },
    coordinatorId: COORD,
    cursor: 0,
    threads: [thread(COORD, { parentId: undefined, depth: 0, label: 'Launch' })] as ThreadRecord[],
    messages: [],
    inboxMessages: [],
    memory: [],
    library: { artifacts: [], resources: [] },
    ...partial,
  }
}

describe('mainTimeline', () => {
  it('keeps locally selected reply links across reconnect snapshots', () => {
    const reply = envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' } })
    const fresh = snapshot({ messages: [reply] })
    const state = fromSnapshot(fresh, { [reply.messageId]: 'source-message' })
    const reconnected = reduceProject(state, { type: 'snapshot', snapshot: fresh })
    expect(reconnected.messages[0]?.causationId).toBe('source-message')
  })
  it('replaces stale state from a reconnect snapshot', () => {
    const stale = fromSnapshot(snapshot({ threads: [thread(T1, { state: 'working' })] }))
    const fresh = snapshot({ threads: [thread(T1, { state: 'done' }), thread(T2)], running: { [T1]: false, [T2]: false } })
    const state = reduceProject(stale, { type: 'snapshot', snapshot: fresh })
    expect(threadState(state, state.threads[T1]!)).toBe('done')
    expect(state.threads[T2]?.goal).toBe('do it')
    expect(state.running[T1]).toBe(false)
  })
  it('restores both directions of an Agent exchange without leaking user chat or other pairs', () => {
    const dispatch = envelope({ kind: 'dispatch', sender: { kind: 'agent', id: COORD }, recipients: [{ kind: 'agent', id: T1 }], threadId: T1, text: 'Fix parser' })
    const report = envelope({ kind: 'progress', sender: { kind: 'agent', id: T1 }, recipients: [{ kind: 'agent', id: COORD }], placement: { kind: 'thread', threadId: T1 }, text: 'Found cause' })
    const nested = envelope({ kind: 'dispatch', sender: { kind: 'agent', id: T1 }, recipients: [{ kind: 'agent', id: T2 }], placement: { kind: 'thread', threadId: T2 }, text: 'Check output' })
    const user = envelope({ kind: 'user-thread', sender: { kind: 'user', id: 'user' }, recipients: [{ kind: 'agent', id: T1 }], placement: { kind: 'thread', threadId: T1 }, text: 'Private direct note' })
    let state = fromSnapshot(snapshot({ messages: [dispatch], inboxMessages: [report], agentMessages: [nested, report, dispatch], threadMessages: [user] }))
    expect(exchangeMessages(state, COORD, T1).map(m => m.text)).toEqual(['Fix parser', 'Found cause'])
    expect(exchangeMessages(state, T1, T2).map(m => m.text)).toEqual(['Check output'])
    // One stack of thread links: the coordinator never appears as a thread.
    expect(mainTimeline(state).filter(item => item.kind === 'threads')).toEqual([
      expect.objectContaining({ threadIds: [T1, T2] }),
    ])
    state = reduceProject(state, { type: 'message', seq: 10, envelope: report })
    expect(exchangeMessages(state, COORD, T1)).toHaveLength(2)
  })
  it('groups consecutive dispatches into one card stack under the coordinator turn', () => {
    const state = fromSnapshot(snapshot({
      threads: [thread(COORD, { depth: 0 }), thread(T1), thread(T2)],
      messages: [
        envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' }, text: 'ship it' }),
        envelope({ kind: 'dispatch', sender: { kind: 'agent', id: COORD }, threadId: T1 }),
        envelope({ kind: 'dispatch', sender: { kind: 'agent', id: COORD }, threadId: T2 }),
        envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Both running.' }),
      ],
    }))
    expect(mainTimeline(state).map(item => item.kind)).toEqual(['user', 'threads', 'coordinator'])
    expect(mainTimeline(state)[1]).toMatchObject({ threadIds: [T1, T2] })
  })

  it('places pushes and pull requests by the time they last changed', () => {
    const push = { kind: 'resource', id: 'git-1', seq: 1, version: 2, author: T1, source: {}, createdAt: 1, updatedAt: 1500, deleted: false,
      data: { title: 'Pushed main', uri: 'https://github.com/o/r/tree/main', git: { kind: 'push' as const, status: 'pushed' as const } } }
    const link = { ...push, id: 'plain', data: { title: 'Docs', uri: 'https://example.com' } }
    const state = fromSnapshot(snapshot({
      messages: [
        envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' }, text: 'ship it', createdAt: 1000 }),
        envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Shipped.', createdAt: 2000 }),
      ],
      library: { artifacts: [], resources: [push, link] },
    }))
    expect(mainTimeline(state).map(item => item.kind)).toEqual(['user', 'git', 'coordinator'])
  })

  it('links each thread once, where it first came up', () => {
    const state = fromSnapshot(snapshot({
      threads: [thread(COORD, { depth: 0 }), thread(T1)],
      messages: [
        envelope({ kind: 'dispatch', sender: { kind: 'agent', id: COORD }, recipients: [{ kind: 'agent', id: T1 }] }),
        envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Started.' }),
      ],
      agentMessages: [
        envelope({ kind: 'request', sender: { kind: 'agent', id: T1 }, recipients: [{ kind: 'agent', id: COORD }], placement: { kind: 'thread', threadId: T1 }, createdAt: 10 ** 9 }),
      ],
    }))
    expect(mainTimeline(state).map(item => item.kind)).toEqual(['threads', 'coordinator'])
  })

  it('keeps raw model chunks out of chat until an explicit reply is published', () => {
    let state = fromSnapshot(snapshot())
    state = reduceProject(state, { type: 'agent-status', agentId: COORD, status: 'running' })
    state = reduceProject(state, { type: 'chunk', agentId: COORD, text: 'Work' })
    state = reduceProject(state, { type: 'chunk', agentId: COORD, text: 'ing on it' })
    expect(mainTimeline(state)).toEqual([])
    state = reduceProject(state, {
      type: 'message',
      seq: 5,
      envelope: envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Working on it' }),
    })
    expect(mainTimeline(state).map(item => item.kind)).toEqual(['coordinator'])
    expect(state.cursor).toBe(5)
  })

  it('ignores a message it has already seen (optimistic send, then stream echo)', () => {
    const sent = envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' }, text: 'hi' })
    let state = fromSnapshot(snapshot())
    state = reduceProject(state, { type: 'message', seq: 0, envelope: sent })
    state = reduceProject(state, { type: 'message', seq: 3, envelope: sent })
    expect(state.messages).toHaveLength(1)
  })
})

describe('threads', () => {
  it('tracks thread records from commits and live status from agent events', () => {
    let state = fromSnapshot(snapshot())
    const data: Partial<ThreadRecord> = thread(T1, { state: 'working' })
    delete data.id
    state = reduceProject(state, { type: 'commit', kind: 'agent', id: T1, seq: 2, deleted: false, data })
    expect(state.threads[T1]?.label).toBe('t1')
    state = reduceProject(state, { type: 'agent-status', agentId: T1, status: 'idle' })
    expect(threadState(state, state.threads[T1]!)).toBe('idle')
  })

  it('says what a working thread without a checklist is doing, until its run ends', () => {
    let state = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), thread(T1, { state: 'working' })] }))
    expect(threadStatusLine(state, state.threads[T1]!).step).toBeUndefined()
    state = reduceProject(state, { type: 'activity', agentId: T1, text: 'Editing count.mjs' })
    expect(threadStatusLine(state, state.threads[T1]!).step).toBe('Editing count.mjs')
    state = reduceProject(state, { type: 'agent-status', agentId: T1, status: 'idle' })
    expect(state.activity[T1]).toBeUndefined()
  })

  it('keeps the latest report per thread and puts threads that need attention first', () => {
    let state = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), thread(T1, { state: 'blocked' }), thread(T2, { state: 'done' })] }))
    const report = envelope({
      kind: 'complete',
      sender: { kind: 'agent', id: T2 },
      recipients: [{ kind: 'agent', id: COORD }],
      placement: { kind: 'thread', threadId: T2 },
      text: 'All done',
    })
    state = reduceProject(state, { type: 'message', seq: 9, envelope: report })
    expect(latestReport(state, T2)?.text).toBe('All done')
    expect(state.messages).toHaveLength(0)
    const lanes = board(state, {})
    expect(lanes.find(lane => lane.key === 'needs')?.threads.map(t => t.id)).toEqual([T1])
    expect(lanes.find(lane => lane.key === 'ready')?.threads.map(t => t.id)).toEqual([T2])
    expect(threadActivity(state, state.threads[T2]!)).toBe('All done')
  })

  it('never lists the coordinator as a worker thread', () => {
    const state = fromSnapshot(snapshot())
    expect(board(state, {}).every(lane => lane.threads.length === 0)).toBe(true)
  })
})

describe('memory and library', () => {
  it('adds, updates and removes memory from commits', () => {
    let state = fromSnapshot(snapshot())
    state = reduceProject(state, { type: 'commit', kind: 'memory', id: 'm1', seq: 1, deleted: false, data: { text: 'Launch Friday' } })
    state = reduceProject(state, { type: 'commit', kind: 'memory', id: 'm1', seq: 2, deleted: false, data: { text: 'Launch Monday' } })
    expect(state.memory.map(m => m.data.text)).toEqual(['Launch Monday'])
    state = reduceProject(state, { type: 'commit', kind: 'memory', id: 'm1', seq: 3, deleted: true, data: { text: 'Launch Monday' } })
    expect(state.memory).toEqual([])
  })

  it('collects published artifacts', () => {
    const state = reduceProject(fromSnapshot(snapshot()), {
      type: 'commit', kind: 'artifact', id: 'abc', seq: 4, deleted: false, data: { title: 'Notes', hash: 'abc', size: 10, mediaType: 'text/markdown' },
    })
    expect(state.artifacts[0]?.data.title).toBe('Notes')
  })
})

describe('replies', () => {
  it('links a coordinator reply to the thread report it answers', () => {
    const report = envelope({
      kind: 'complete',
      sender: { kind: 'agent', id: T1 },
      recipients: [{ kind: 'agent', id: COORD }],
      placement: { kind: 'thread', threadId: T1 },
      text: 'Found **one** bug',
    })
    const state = fromSnapshot(snapshot({
      threads: [thread(COORD, { depth: 0 }), thread(T1, { label: 'Audit' })],
      messages: [
        envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' }, text: 'go' }),
        envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Noted', causationId: report.messageId }),
      ],
      inboxMessages: [report],
    }))
    const reply = mainTimeline(state)[1]
    expect(reply?.kind === 'coordinator' && reply.replyTo).toEqual([
      { id: report.messageId, who: 'thread', label: 'Audit', agentId: T1, threadId: T1, excerpt: 'Found one bug', inMain: false },
    ])
  })

  it('omits the link when a reply answers the message right above it', () => {
    const ask = envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' }, text: 'hi' })
    const state = fromSnapshot(snapshot({
      messages: [ask, envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'hello', causationId: ask.messageId })],
    }))
    const reply = mainTimeline(state)[1]
    expect(reply?.kind === 'coordinator' && reply.replyTo).toEqual([])
  })

  it('restores reply links the user chose from local storage', () => {
    const answer = envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Plan A or B?' })
    const other = envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Also, B is cheaper.' })
    const mine = envelope({ kind: 'user-message', sender: { kind: 'user', id: 'user' }, text: 'A' })
    const state = fromSnapshot(snapshot({ messages: [answer, other, mine] }), { [mine.messageId]: answer.messageId })
    const item = mainTimeline(state)[2]
    expect(item?.kind === 'user' && item.replyTo.map(r => [r.who, r.excerpt])).toEqual([['coordinator', 'Plan A or B?']])
  })
})

describe('a calm main conversation', () => {
  it('keeps notices about thread messages out of the main conversation', () => {
    const state = fromSnapshot(snapshot({
      threads: [thread(COORD, { depth: 0 }), thread(T1)],
      messages: [
        envelope({ kind: 'dispatch', sender: { kind: 'agent', id: COORD }, threadId: T1 }),
        envelope({ kind: 'notice', sender: { kind: 'user', id: 'user' }, threadId: T1, text: 'The user wrote in thread "t1" (x): hi' }),
      ],
    }))
    expect(mainTimeline(state).map(item => item.kind)).toEqual(['threads'])
  })

  it('attaches published artifacts to the coordinator message that carries them', () => {
    const hash = 'a'.repeat(64)
    const artifact = { kind: 'artifact', id: hash, seq: 1, version: 1, data: { title: 'Plan', hash, size: 10, mediaType: 'text/html' }, author: COORD, source: {}, createdAt: 1, updatedAt: 1, deleted: false }
    const state = fromSnapshot(snapshot({
      library: { artifacts: [artifact], resources: [] },
      messages: [envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: '', refs: [{ hash, size: 10, mediaType: 'text/html' }] })],
    }))
    const [item] = mainTimeline(state)
    expect(item).toMatchObject({ kind: 'coordinator' })
    expect(item?.kind === 'coordinator' && artifactsFor(state, item.refs).map(a => a.data.title)).toEqual(['Plan'])
  })
})

describe('thread status', () => {
  it('shows the active checklist step while a thread works', () => {
    const working = thread(T1, { state: 'working', checklist: [{ title: 'Read the spec', status: 'done' }, { title: 'Run the tests', status: 'active' }] })
    const state = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), working] }))
    expect(threadStatusLine(state, working)).toMatchObject({ label: 'Working', step: 'Run the tests' })
    const done = { ...working, state: 'done' as const }
    const settled = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), done] }))
    expect(threadStatusLine(settled, done)).toEqual({ label: 'Done', tone: 'done' })
  })

  it('marks a settled thread unread until the user opens it', () => {
    const done = thread(T1, { state: 'done', updatedAt: 50 })
    const state = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), done] }))
    expect(isUnread(state, done, {})).toBe(true)
    expect(isUnread(state, done, { [T1]: 50 })).toBe(false)
    expect(isUnread(state, thread(T2, { state: 'working', updatedAt: 60 }), {})).toBe(false)
  })
})

describe('the Board', () => {
  it('moves a reported thread from Ready to Idle once seen, and folds resolved ones away', () => {
    const done = thread(T1, { state: 'done', updatedAt: 50 })
    const resolved = thread(T2, { state: 'resolved', updatedAt: 60 })
    const state = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), done, resolved] }))
    const lane = (seen: Record<string, number>, key: string) => board(state, seen).find(column => column.key === key)?.threads.map(t => t.id)
    expect(lane({}, 'ready')).toEqual([T1])
    expect(lane({ [T1]: 50 }, 'idle')).toEqual([T1])
    expect(lane({}, 'resolved')).toEqual([T2])
    expect(isUnread(state, resolved, {})).toBe(false)
  })

  it('reads the project weather from its most urgent thread', () => {
    const base = [thread(COORD, { depth: 0 })]
    expect(projectWeather(fromSnapshot(snapshot({ threads: base })))).toBe('clear')
    expect(projectWeather(fromSnapshot(snapshot({ threads: [...base, thread(T1, { state: 'working' })] })))).toBe('drizzle')
    expect(projectWeather(fromSnapshot(snapshot({ threads: [...base, thread(T1, { state: 'working' }), thread(T2, { state: 'working' })] })))).toBe('rain')
    expect(projectWeather(fromSnapshot(snapshot({ threads: [...base, thread(T1, { state: 'working' }), thread(T2, { state: 'waiting' })] })))).toBe('snow')
    expect(projectWeather(fromSnapshot(snapshot({ threads: [...base, thread(T1, { state: 'failed' }), thread(T2, { state: 'waiting' })] })))).toBe('storm')
  })

  it('tells what threads did lately, newest first, and leaves the coordinator out', () => {
    const state = fromSnapshot(snapshot({
      threads: [thread(COORD, { depth: 0 }), thread(T1, { label: 'Writer', goal: 'Write the guide.', createdAt: 10 }), thread(T2, { label: 'Research', createdAt: 20 })],
      inboxMessages: [
        envelope({ kind: 'request', sender: { kind: 'agent', id: T2 }, text: 'Should we cover **hardware**?', createdAt: 40 }),
        envelope({ kind: 'complete', sender: { kind: 'agent', id: T1 }, text: 'Draft ready.', createdAt: 50 }),
        envelope({ kind: 'dispatch', sender: { kind: 'agent', id: COORD }, text: 'Go.', createdAt: 60 }),
      ],
      library: {
        artifacts: [{ kind: 'artifact', id: 'a1', seq: 1, version: 1, author: T1, source: {}, createdAt: 45, updatedAt: 45, deleted: false,
          data: { title: 'Guide', hash: 'h', size: 1, mediaType: 'text/markdown' } }],
        resources: [{ kind: 'resource', id: 'r1', seq: 2, version: 1, author: T1, source: {}, createdAt: 55, updatedAt: 55, deleted: false,
          data: { title: 'Pull request #12', uri: 'https://example.com/pr/12', git: { kind: 'pull-request', status: 'opened', number: 12 } } }],
      },
    }))
    expect(boardFeed(state, 10).map(event => [event.kind, event.label, event.text])).toEqual([
      ['pull-request', 'Writer', '#12'],
      ['finished', 'Writer', 'Draft ready.'],
      ['output', 'Writer', 'Guide'],
      ['asked', 'Research', 'Should we cover hardware?'],
      ['started', 'Research', 'do it'],
      ['started', 'Writer', 'Write the guide.'],
    ])
    expect(boardFeed(state)).toHaveLength(4)
  })

  it('counts today from midnight', () => {
    const now = new Date(2026, 9, 4, 15, 0).getTime()
    const morning = new Date(2026, 9, 4, 9, 0).getTime()
    const yesterday = new Date(2026, 9, 3, 23, 0).getTime()
    const state = fromSnapshot(snapshot({
      threads: [thread(COORD, { depth: 0 }), thread(T1, { createdAt: morning, updatedAt: morning, state: 'done' }), thread(T2, { createdAt: yesterday, updatedAt: yesterday, state: 'done' })],
    }))
    expect(today(state, now)).toEqual({ started: 1, finished: 1, artifacts: 0 })
    const usage = { total: { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 }, since: { responses: 2, promptTokens: 900, completionTokens: 100, cachedTokens: 0 }, byThread: [] }
    expect(today(state, now, usage).tokens).toBe(1000)
  })

  describe('greeting', () => {
    const lanes = (lanes: Partial<Record<BoardColumn['key'], ThreadRecord[]>>): BoardColumn[] =>
      (['needs', 'working', 'ready', 'idle', 'resolved'] as const).map(key => ({ key, label: key, hint: '', threads: lanes[key] ?? [] }))
    const writer = thread(T1, { label: 'Writer' })
    const research = thread(T2, { label: 'Research' })

    it('says who needs you and recaps yesterday in the morning', () => {
      const now = new Date(2026, 9, 4, 9, 0).getTime()
      const yesterday = new Date(2026, 9, 3, 16, 0).getTime()
      const state = fromSnapshot(snapshot({
        threads: [thread(COORD, { depth: 0 }), { ...writer, createdAt: yesterday, updatedAt: yesterday, state: 'done' }, research],
      }))
      expect(greeting(lanes({ needs: [research], ready: [writer] }), state, now)).toEqual({
        title: 'Good morning.',
        now: 'Research is waiting on you. Writer has a result ready.',
        recap: 'Yesterday, 1 thread finished.',
      })
    })

    it('suggests lunch when nothing needs you at midday', () => {
      const now = new Date(2026, 9, 4, 12, 30).getTime()
      const state = fromSnapshot(snapshot())
      expect(greeting(lanes({}), state, now)).toEqual({ title: 'Lunchtime.', now: 'Nothing needs you, so go and eat.' })
      expect(greeting(lanes({ working: [writer, research] }), state, now).now)
        .toBe('Writer and Research are still working, so there is nothing to do but wait. A good moment for lunch.')
    })

    it('recaps today so far in the afternoon, with tokens', () => {
      const now = new Date(2026, 9, 4, 15, 0).getTime()
      const morning = new Date(2026, 9, 4, 10, 0).getTime()
      const state = fromSnapshot(snapshot({ threads: [thread(COORD, { depth: 0 }), { ...writer, createdAt: morning, updatedAt: morning, state: 'done' }] }))
      const usage = { total: { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 }, since: { responses: 2, promptTokens: 12_000, completionTokens: 400, cachedTokens: 0 }, byThread: [] }
      expect(greeting(lanes({ idle: [writer] }), state, now, usage)).toEqual({
        title: 'Good afternoon.',
        now: 'Nothing needs you right now.',
        recap: 'So far today, 1 thread finished, using 12k tokens.',
      })
    })
  })
})

describe('reactions', () => {
  it('groups a message’s reactions by emoji and follows live commits, including take-backs', () => {
    const message = envelope({ kind: 'agent-reply', sender: { kind: 'agent', id: COORD }, text: 'Shipped.' })
    let state = fromSnapshot(snapshot({ messages: [message], reactions: [{ messageId: message.messageId, emoji: '🎉', by: { kind: 'agent', id: COORD }, createdAt: 1 }] }))
    const id = reactionKey(message.messageId, { kind: 'user', id: 'user' }, '🎉')
    expect(id).toBe(`${message.messageId}:user:tada`)
    state = reduceProject(state, { type: 'commit', kind: 'reaction', id, seq: 5, deleted: false, data: { messageId: message.messageId, emoji: '🎉', by: { kind: 'user', id: 'user' }, createdAt: 2 } })
    expect(reactionsOf(state, message.messageId)).toEqual([{ emoji: '🎉', count: 2, mine: true, names: ['Coordinator', 'You'] }])
    state = reduceProject(state, { type: 'commit', kind: 'reaction', id, seq: 6, deleted: true, data: { messageId: message.messageId, emoji: '🎉', by: { kind: 'user', id: 'user' }, createdAt: 2 } })
    expect(reactionsOf(state, message.messageId)).toEqual([{ emoji: '🎉', count: 1, mine: false, names: ['Coordinator'] }])
  })
})

it('keeps only open decisions from the commit stream', () => {
  const base = fromSnapshot({
    project: { id: 'p', name: 'P', coordinatorId: 'c', createdAt: 1, updatedAt: 1 },
    coordinatorId: 'c', cursor: 0, threads: [], messages: [], inboxMessages: [], memory: [],
    library: { artifacts: [], resources: [] },
  })
  const data = {
    askedBy: 'c', question: 'Ship it?', options: [{ label: 'Yes', consequence: 'Ships.' }, { label: 'No', consequence: 'Waits.' }],
    recommended: 0, state: 'open', createdAt: 5,
  }
  const open = reduceProject(base, { type: 'commit', kind: 'decision', id: 'd1', seq: 1, data, deleted: false })
  expect(open.decisions.map(decision => decision.id)).toEqual(['d1'])
  const answered = reduceProject(open, { type: 'commit', kind: 'decision', id: 'd1', seq: 2, data: { ...data, state: 'answered', choice: 1 }, deleted: false })
  expect(answered.decisions).toEqual([])
})

it('lists results that arrived while the user was away and are still unread', () => {
  const thread = (id: string, state: ThreadRecord['state'], updatedAt: number): ThreadRecord => ({
    id, projectId: 'p', parentId: 'c', label: id, goal: id, state, depth: 1, permission: 'read-only', createdAt: 1, updatedAt,
  })
  const state = fromSnapshot({
    project: { id: 'p', name: 'P', coordinatorId: 'c', createdAt: 1, updatedAt: 1 },
    coordinatorId: 'c', cursor: 0, memory: [], messages: [], inboxMessages: [], library: { artifacts: [], resources: [] },
    threads: [
      { ...thread('c', 'idle', 1), depth: 0 },
      thread('before', 'done', 50),
      thread('done', 'done', 150),
      thread('read', 'done', 160),
      thread('failed', 'failed', 170),
      thread('asking', 'waiting', 180),
    ],
  })
  const digest = awayDigest(state, { read: 160 }, 100)
  expect(digest.done.map(entry => entry.id)).toEqual(['done'])
  expect(digest.failed.map(entry => entry.id)).toEqual(['failed'])
})
