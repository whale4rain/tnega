import { expect, it } from 'vitest'
import type { DeskWorkStage, DeskWorkView } from '@tnega/client/desk'
import { age, deskHash, deskRouteFromHash, greeting, laneOf, lanes, lightOf, loginList, rowLine, todaySummary, topicLabel, whyLine } from './model'

function view(stage: DeskWorkStage, extra: Partial<DeskWorkView['work']> = {}, at = 1): DeskWorkView {
  return {
    stage,
    group: stage.startsWith('you') ? 'you' : stage.startsWith('tnega') ? 'tnega' : stage === 'others' ? 'others' : 'done',
    follows: [{ topicId: 't1', workId: 'w', own: false, context: false }],
    topics: [{ id: 't1', sourceId: 's', externalKey: 'issue/212', url: 'https://github.com/acme/app/issues/212' }],
    work: {
      id: `w-${stage}-${at}`, title: 'Bump Playwright', createdAt: at, inputs: [],
      mandate: { askedBy: { sourceId: 's', actor: { id: 'alice', bot: false } }, topicId: 't1', strength: 'explicit', scope: 'Bump it.', rules: [], policyVersion: 3 },
      origin: { signalId: 'sig', topicId: 't1' },
      ...extra,
    },
  }
}

it('reads the Desk pages from the URL and writes them back', () => {
  expect(deskRouteFromHash('#desk')).toEqual({ page: 'today' })
  expect(deskRouteFromHash('#/desk/forecast')).toEqual({ page: 'forecast' })
  expect(deskRouteFromHash('#desk/work/abc-123')).toEqual({ page: 'work', workId: 'abc-123' })
  expect(deskRouteFromHash('#desk/rules/x')).toBeUndefined()
  expect(deskRouteFromHash('#desk/nope')).toBeUndefined()
  expect(deskRouteFromHash('#p/123')).toBeUndefined()
  expect(deskRouteFromHash('#desktop-session')).toBeUndefined()
  expect(deskHash({ page: 'work', workId: 'abc' })).toBe('#desk/work/abc')
  expect(deskHash({ page: 'today' })).toBe('#desk')
})

it('puts each stage in one lane with one light', () => {
  expect([laneOf(view('you.answer')), lightOf(view('you.answer'))]).toEqual(['needs', 'warn'])
  expect([laneOf(view('you.failed')), lightOf(view('you.failed'))]).toEqual(['needs', 'err'])
  expect([laneOf(view('tnega.working')), lightOf(view('tnega.working'))]).toEqual(['working', 'work'])
  expect([laneOf(view('you.review')), lightOf(view('you.review'))]).toEqual(['ready', 'ok'])
  expect(lightOf(view('ended', { ended: { at: 2, by: 'x', outcome: 'merged' } }))).toBe('ok')
  expect(lightOf(view('ended', { ended: { at: 2, by: 'x', outcome: 'stopped' } }))).toBe('idle')
})

it('shows the question first, then the latest report, and says where a request came from', () => {
  expect(rowLine(view('you.answer', { ask: { question: 'Hold or pin?', at: 2 }, latestReport: { kind: 'waiting', text: 'tests', at: 2 } }))).toBe('Hold or pin?')
  expect(rowLine(view('tnega.working', { latestReport: { kind: 'progress', text: 'Running tests', at: 2 } }))).toBe('Running tests')
  expect(whyLine(view('tnega.working'))).toBe('alice asked on issue #212')
  const inferred = view('tnega.working', { mandate: { askedBy: { sourceId: 's', actor: { id: 'ci[bot]', name: 'CI', bot: true } }, topicId: 't1', strength: 'inferred', scope: 'x', rules: ['flaky'], policyVersion: 3 } })
  expect(whyLine(inferred, [{ id: 'flaky', text: 'Fix flaky tests', enabled: true }])).toBe('Rule “Fix flaky tests” · CI on issue #212')
  expect(topicLabel({ externalKey: 'pr/14' })).toBe('pull request #14')
  expect(topicLabel({ externalKey: 'check/main' })).toBe('checks on main')
})

it('orders lanes and keeps only the latest finished work', () => {
  const done = [1, 2, 3, 4].map(at => view('ended', { ended: { at, by: 'x', outcome: 'completed' } }, at))
  const groups = lanes([...done, view('tnega.working'), view('you.answer', { ask: { question: '?', at: 5 } })], 2)
  expect(groups.map(group => [group.lane, group.works.length])).toEqual([['needs', 1], ['working', 1], ['done', 2]])
  expect(groups.at(-1)?.works.map(entry => entry.work.ended?.at)).toEqual([4, 3])
})

it('words the summary, the greeting, ages and typed logins', () => {
  expect(todaySummary({ needs: 2, working: 1, ready: 0, others: 0, done: 0 })).toBe('Two things wait for you. One piece of work is running.')
  expect(todaySummary({ needs: 0, working: 0, ready: 0, others: 0, done: 3 })).toBe('Nothing needs you. tnega is listening.')
  expect(greeting(9)).toBe('Good morning')
  expect(age(0, 90_000)).toBe('1 min')
  expect(age(0, 3 * 3_600_000)).toBe('3 h')
  expect(loginList('@alice, bob\nbob  carol')).toEqual(['alice', 'bob', 'carol'])
})
