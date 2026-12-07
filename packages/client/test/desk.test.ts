import { describe, expect, it } from 'vitest'
import { deskDock, deskYourTurn, type DeskWorkView } from '../src/desk.js'

const view = (id: string, group: DeskWorkView['group'], at: number): DeskWorkView => ({
  work: {
    id, title: id, createdAt: at, inputs: [],
    mandate: { askedBy: { sourceId: 's', actor: { id: 'alice', bot: false } }, topicId: 't', strength: 'explicit', scope: 'x', rules: [], policyVersion: 1 },
    origin: { signalId: 'sig', topicId: 't' },
  },
  stage: group === 'you' ? 'you.review' : group === 'tnega' ? 'tnega.working' : group === 'others' ? 'others' : 'ended',
  group,
  follows: [],
})

describe('the Desk dock', () => {
  it('groups Works by whose turn it is, your turn first, newest change first', () => {
    const dock = deskDock([view('a', 'done', 1), view('b', 'tnega', 2), view('c', 'you', 3), view('d', 'you', 5)])
    expect(dock.map(group => [group.group, group.works.map(entry => entry.work.id)])).toEqual([
      ['you', ['d', 'c']], ['tnega', ['b']], ['done', ['a']],
    ])
  })

  it('orders by the latest change, and keeps only the recent finished Works', () => {
    const touched = view('old', 'you', 1)
    touched.work.latestReport = { kind: 'ready', text: 'done', at: 10 }
    expect(deskDock([view('new', 'you', 5), touched])[0]?.works.map(entry => entry.work.id)).toEqual(['old', 'new'])
    const done = Array.from({ length: 30 }, (_, index) => view(`w${index}`, 'done', index))
    expect(deskDock(done, { doneLimit: 3 })[0]?.works.map(entry => entry.work.id)).toEqual(['w29', 'w28', 'w27'])
    expect(deskYourTurn([view('a', 'you', 1), view('b', 'done', 1)])).toBe(1)
  })
})
