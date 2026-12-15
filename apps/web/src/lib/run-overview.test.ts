import { expect, it } from 'vitest'
import { overviewOf } from './run-overview'
import { duration, lastPullUrl, pullLine, pullNeedsYou, type PullListItem } from './pulls-api'
import type { Entry } from './timeline'

it('finds the last pull request a task opened or named, in tool output or a reply', () => {
  const entries: Entry[] = [
    { kind: 'agent', id: 'a1', status: 'done', blocks: [
      { kind: 'tool', id: 't1', tool: { callId: 'c1', name: 'shell', args: { command: 'gh pr create' }, status: 'ok', output: { stdout: 'https://github.com/acme/app/pull/12\n' } } },
    ] },
    { kind: 'agent', id: 'a2', status: 'done', blocks: [{ kind: 'text', id: 'x', text: 'Opened https://github.com/acme/app/pull/13 for you.' }] },
  ]
  expect(overviewOf('w\ns', entries, false, undefined).pullRequest).toBe('https://github.com/acme/app/pull/13')
  expect(overviewOf('w\ns', entries.slice(0, 1), false, undefined).pullRequest).toBe('https://github.com/acme/app/pull/12')
  expect(overviewOf('w\ns', [], false, undefined).pullRequest).toBeUndefined()
  expect(lastPullUrl('see https://github.com/acme/app/issues/3')).toBeUndefined()
})

it('words a pull request row and says when it waits on you', () => {
  const base: PullListItem = { url: 'u', repo: 'a/b', number: 1, title: 't', author: 'me', state: 'open', relation: 'mine', updatedAt: '',
    checks: { failed: 0, running: 0, total: 3 }, approved: false, autoMerge: false, readiness: { ready: false, reasons: [] } }
  expect(pullLine({ ...base, changesRequestedBy: 'dana', checks: { failed: 1, running: 0, total: 3 } })).toBe('Changes requested by dana · 1 check failing')
  expect(pullLine({ ...base, approved: true })).toBe('Approved · all checks passed')
  expect(pullLine({ ...base, relation: 'review', author: 'sam' })).toBe('by sam · your review is requested')
  expect(pullNeedsYou(base)).toBe(false)
  expect(pullNeedsYou({ ...base, readiness: { ready: true, reasons: [] } })).toBe(true)
  expect(pullNeedsYou({ ...base, checks: { failed: 1, running: 0, total: 3 }, autoMerge: true })).toBe(false)
  expect([duration(42), duration(110), duration(180)]).toEqual(['42s', '1m 50s', '3m'])
})

it('takes tnega’s draft review from its draft_review call, and its link as the pull request', () => {
  const args = { url: 'https://github.com/acme/gw/pull/140', summary: 'Sound.', notes: [{ path: 'a.ts', line: 3, body: 'Hm.' }, { path: 'b.ts', body: 'no line' }] }
  const entries: Entry[] = [{ kind: 'agent', id: 'a', status: 'done', blocks: [
    { kind: 'tool', id: 't', tool: { callId: 'c', name: 'draft_review', args, status: 'ok', output: { drafted: 1 } } },
  ] }]
  const overview = overviewOf('w\ns', entries, false, undefined)
  expect(overview.pullRequest).toBe('https://github.com/acme/gw/pull/140')
  expect(overview.review).toEqual({ url: 'https://github.com/acme/gw/pull/140', summary: 'Sound.', notes: [{ path: 'a.ts', line: 3, body: 'Hm.' }] })
})
