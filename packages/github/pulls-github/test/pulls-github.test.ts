import { expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { PullsError } from '@tnega/pulls'
import { githubPulls } from '../src/index.js'

const PR = {
  id: 'PR_1', url: 'https://github.com/acme/app/pull/131', number: 131, title: 'fix(web): keep the click gesture', isDraft: false, state: 'OPEN', merged: false,
  headRefName: 'claude/safari', baseRefName: 'main', changedFiles: 2, additions: 64, deletions: 9,
  author: { login: 'me' }, reviewDecision: 'CHANGES_REQUESTED', mergeable: 'MERGEABLE', autoMergeRequest: null,
  repository: { nameWithOwner: 'acme/app' },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
    { __typename: 'CheckRun', name: 'typecheck', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-15T10:00:00Z', completedAt: '2026-12-15T10:00:42Z', detailsUrl: 'https://x/1', title: null },
    { __typename: 'CheckRun', name: 'e2e (webkit)', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-15T10:00:00Z', completedAt: '2026-12-15T10:03:00Z', detailsUrl: 'https://x/2', title: 'export works in Safari' },
    { __typename: 'StatusContext', context: 'deploy', state: 'PENDING', description: 'Waiting', targetUrl: null },
  ] } } } }] },
  reviewThreads: { nodes: [
    { id: 'T1', isResolved: false, path: 'download.ts', line: 43, comments: { nodes: [{ databaseId: 9, author: { login: 'dana' }, body: 'Use finally?', createdAt: '2026-12-15T10:05:00Z' }] } },
    { id: 'T2', isResolved: true, path: 'a.ts', line: 1, comments: { nodes: [] } },
  ] },
  latestReviews: { nodes: [{ author: { login: 'dana' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-12-15T10:06:00Z' }] },
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'sam' } }] },
}

function fake(answer: (path: string, body: unknown) => unknown) {
  const calls: Array<{ path: string; method: string; body: unknown; auth: string | null }> = []
  const fetcher: typeof fetch = async (input, init) => {
    const path = String(input).replace('https://api.github.com', '')
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ path, method: init?.method ?? 'GET', body, auth: new Headers(init?.headers).get('authorization') })
    const result = answer(path, body)
    if (result instanceof Response) return result
    return new Response(JSON.stringify(result ?? {}), { status: 200 })
  }
  return { fetcher, calls }
}

async function service(fetcher: typeof fetch) {
  const ctx = new Context()
  await ctx.plugin(githubPulls, { fetch: fetcher })
  return ctx.pulls
}

it('reads a pull request with its checks, open threads and why it cannot merge', async () => {
  const { fetcher, calls } = fake(() => ({ data: { viewer: { login: 'me' }, repository: { pullRequest: PR } } }))
  const pulls = await service(fetcher)
  const detail = await pulls.view({ token: 't0k' }, 'https://github.com/acme/app/pull/131')
  expect(calls[0]).toMatchObject({ path: '/graphql', method: 'POST', auth: 'Bearer t0k' })
  expect(detail).toMatchObject({ number: 131, repo: 'acme/app', state: 'open', head: 'claude/safari', base: 'main', files: 2, additions: 64, deletions: 9, mine: true, requested: ['sam'], autoMerge: false })
  expect(detail.checks).toEqual([
    { name: 'typecheck', status: 'passed', seconds: 42, url: 'https://x/1' },
    { name: 'e2e (webkit)', status: 'failed', seconds: 180, summary: 'export works in Safari', url: 'https://x/2' },
    { name: 'deploy', status: 'running', summary: 'Waiting' },
  ])
  expect(detail.threads.map(thread => [thread.id, thread.resolved, thread.comments.length])).toEqual([['T1', false, 1], ['T2', true, 0]])
  expect(detail.reviews).toEqual([{ author: 'dana', state: 'changes', at: '2026-12-15T10:06:00Z' }])
  expect(detail.readiness).toEqual({ ready: false, reasons: ['1 check failing', 'Changes requested'] })
})

it('lists my pull requests and ones I am asked to review once each, newest first', async () => {
  const { fetcher } = fake((_path, body) => {
    const q = String(Reflect.get(Object(body), 'variables')?.q ?? '')
    const mine = { ...PR, updatedAt: '2026-12-15T09:00:00Z' }
    const other = { ...PR, url: 'https://github.com/acme/gw/pull/140', number: 140, author: { login: 'sam' }, reviewDecision: 'REVIEW_REQUIRED', updatedAt: '2026-12-15T11:00:00Z' }
    return { data: { search: { nodes: q.includes('author:@me') ? [mine] : [other, mine] } } }
  })
  const pulls = await service(fetcher)
  const items = await pulls.list({ token: 't' })
  expect(items.map(item => [item.number, item.relation])).toEqual([[140, 'review'], [131, 'mine']])
  expect(items[1]).toMatchObject({ changesRequestedBy: 'dana', checks: { failed: 1, running: 1, total: 3 } })
})

it('merges, closes, replies and reviews through REST with the asker’s token', async () => {
  const { fetcher, calls } = fake(() => ({}))
  const pulls = await service(fetcher)
  const url = 'https://github.com/acme/app/pull/131'
  await pulls.merge({ token: 't' }, url, 'squash')
  await pulls.close({ token: 't' }, url)
  await pulls.reply({ token: 't' }, url, 9, 'Done')
  await pulls.review({ token: 't' }, url, { verdict: 'request-changes', body: 'See notes', comments: [{ path: 'a.ts', line: 3, body: 'Why?' }] })
  expect(calls.map(call => `${call.method} ${call.path}`)).toEqual([
    'PUT /repos/acme/app/pulls/131/merge',
    'PATCH /repos/acme/app/pulls/131',
    'POST /repos/acme/app/pulls/131/comments/9/replies',
    'POST /repos/acme/app/pulls/131/reviews',
  ])
  expect(calls[0]!.body).toEqual({ merge_method: 'squash' })
  expect(calls[3]!.body).toEqual({ event: 'REQUEST_CHANGES', body: 'See notes', comments: [{ path: 'a.ts', line: 3, side: 'RIGHT', body: 'Why?' }] })
})

it('turns GitHub refusals into typed errors', async () => {
  const { fetcher } = fake(path => path.includes('/merge')
    ? new Response(JSON.stringify({ message: 'Pull Request is not mergeable' }), { status: 405 })
    : { errors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }] })
  const pulls = await service(fetcher)
  await expect(pulls.merge({ token: 't' }, 'https://github.com/acme/app/pull/1', 'squash')).rejects.toMatchObject({ code: 'PULLS_INVALID' })
  await expect(pulls.view({ token: 't' }, 'https://github.com/acme/app/pull/1')).rejects.toBeInstanceOf(PullsError)
  await expect(pulls.view({ token: 't' }, 'https://example.com/x')).rejects.toMatchObject({ code: 'PULLS_INVALID' })
})

it('lists changed files with their hunks and reads the description’s first paragraph', async () => {
  const { fetcher, calls } = fake(path => path.includes('/files')
    ? [{ filename: 'src/retry.ts', status: 'modified', additions: 38, deletions: 2, patch: '@@ -12,3 +12,3 @@\n-a\n+b' }, { filename: 'logo.png', status: 'added', additions: 0, deletions: 0 }]
    : { data: { viewer: { login: 'me' }, repository: { pullRequest: { ...PR, body: '<!-- meta -->\n_Requested by **x**_\n\n## Summary\n\nStops agents **in parallel**, see [the test](https://x).\n\nMore.' } } } })
  const pulls = await service(fetcher)
  const files = await pulls.files({ token: 't' }, 'https://github.com/acme/app/pull/131')
  expect(calls[0]!.path).toBe('/repos/acme/app/pulls/131/files?per_page=100&page=1')
  expect(files).toEqual([
    { path: 'src/retry.ts', status: 'modified', additions: 38, deletions: 2, patch: '@@ -12,3 +12,3 @@\n-a\n+b' },
    { path: 'logo.png', status: 'added', additions: 0, deletions: 0 },
  ])
  expect((await pulls.view({ token: 't' }, 'https://github.com/acme/app/pull/131')).summary).toBe('Stops agents in parallel, see the test.')
})

it('rejects dot segments and zero PR numbers, keeps partial search results, and sends a body for inline-only request-changes', async () => {
  const { fetcher, calls } = fake(path => path === '/graphql'
    ? { errors: [{ type: 'FORBIDDEN', message: 'SAML required for one org' }], data: { search: { nodes: [PR] } } }
    : {})
  const pulls = await service(fetcher)
  await expect(pulls.view({ token: 't' }, 'https://github.com/../etc/pull/1')).rejects.toMatchObject({ code: 'PULLS_INVALID' })
  await expect(pulls.view({ token: 't' }, 'https://github.com/acme/app/pull/0')).rejects.toMatchObject({ code: 'PULLS_INVALID' })
  expect((await pulls.list({ token: 't' })).map(each => each.number)).toEqual([131])
  await pulls.review({ token: 't' }, 'https://github.com/acme/app/pull/131', {
    verdict: 'request-changes', body: '', comments: [{ path: 'a.ts', line: 3, body: 'Fix' }],
  })
  expect(calls.at(-1)?.body).toMatchObject({ event: 'REQUEST_CHANGES', body: 'See inline comments.' })
})
