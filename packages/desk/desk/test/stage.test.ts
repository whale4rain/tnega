import { describe, expect, it } from 'vitest'
import { DEFAULT_BUDGET, deskEffectKey, stageGroup, workStage, type Assignment, type Work, type WorkStage } from '../src/index.js'

function work(patch: Partial<Work> = {}): Work {
  return {
    id: 'w', deskId: 'd', title: 'Fix it',
    mandate: { askedBy: { sourceId: 's', actor: { id: 'alice', bot: false } }, topicId: 't', strength: 'explicit', scope: 'fix', rules: [], policyVersion: 1, budget: DEFAULT_BUDGET },
    origin: { signalId: 'g', signalIds: ['g'], topicId: 't' },
    replyPaths: [],
    inputs: [{ id: 'i1', kind: 'signal', signalId: 'g', text: 'please', at: 100 }],
    createdAt: 100,
    ...patch,
  }
}

const assignment = (status: Assignment['status']): Assignment => ({ id: 'a', deskId: 'd', workId: 'w', status, createdAt: 100 })

describe('workStage', () => {
  it.each([
    ['ended wins over everything', work({ ended: { at: 1, by: 'x', outcome: 'stopped' }, ask: { question: 'q', at: 1 } }), assignment('running'), 'ended'],
    ['a failed delivery waits on you', work({ delivery: { error: 'down', at: 1 }, ask: { question: 'q', at: 1 } }), assignment('running'), 'you.delivery'],
    ['a question waits on you', work({ ask: { question: 'q', at: 1 } }), assignment('running'), 'you.answer'],
    ['a ready report waits for review', work({ latestReport: { kind: 'ready', text: 'done', at: 200 } }), assignment('running'), 'you.review'],
    ['a person writing after a ready report hands it back', work({ latestReport: { kind: 'ready', text: 'done', at: 200 }, inputs: [{ id: 'i2', kind: 'signal', text: 'one more', at: 300 }] }), assignment('running'), 'tnega.working'],
    ['a blocked report waits on you', work({ latestReport: { kind: 'blocked', text: 'no key', at: 200 } }), assignment('running'), 'you.blocked'],
    ['a person answering a block hands it back', work({ latestReport: { kind: 'blocked', text: 'no key', at: 200 }, inputs: [{ id: 'i2', kind: 'signal', text: 'here', at: 300 }] }), assignment('running'), 'tnega.working'],
    ['a failure waits on you', work({ latestReport: { kind: 'failed', text: 'x', at: 200 } }), assignment('running'), 'you.failed'],
    ['no Assignment yet is queued', work(), undefined, 'tnega.queued'],
    ['a pending Assignment is queued', work(), assignment('pending'), 'tnega.queued'],
    ['waiting on someone else', work({ latestReport: { kind: 'waiting', text: 'asked', at: 200 } }), assignment('running'), 'others'],
    ['a running Assignment is working', work(), assignment('running'), 'tnega.working'],
  ] as const)('%s', (_name, value, latest, stage) => {
    expect(workStage(value, latest)).toBe(stage)
  })

  it('groups stages by whose turn it is', () => {
    const stages: WorkStage[] = ['you.answer', 'tnega.working', 'others', 'ended']
    expect(stages.map(stageGroup)).toEqual(['you', 'tnega', 'others', 'done'])
  })

  it('keys every effect by its Desk', () => {
    expect(deskEffectKey('d1', 'launch', 'a1')).toBe('d1:launch:a1')
  })
})
