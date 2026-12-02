import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { accountsPg } from '@tnega/accounts-pg'
import { accountsRoutes } from '@tnega/accounts-routes'
import type { LLMAdapter, LLMCompletion } from '@tnega/agent'
import { ApprovalBroker } from '@tnega/approval-host'
import { Context } from '@tnega/core'
import { DESK_SENDER } from '@tnega/desk-threads'
import { effectsPg } from '@tnega/effects-pg'
import { workspaceProjectStateRoot } from '@tnega/home'
import { ProjectHost } from '@tnega/project-host'
import { deskCapability, deskProjectExtensions, type DeskCapabilitySpec } from '@tnega/runtime'
import { webServer } from '@tnega/web-kit'
import { commentWebhook, eventWebhook, mockGithub } from '../../desk/desk-engine/test/mock-github.js'

const REPO = 'acme/widgets'
const PASSWORD = 'correct horse battery'
let db: PGlite
const cleanups: Array<() => Promise<void>> = []

beforeAll(async () => {
  db = new PGlite()
  await db.waitReady
})
afterAll(async () => {
  await db.close()
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * A model that plays both roles from what it is shown: the coordinator
 * accepts a Desk candidate with work_route, and a Work's thread reports it
 * ready with a reply. After a tool result it ends its turn with a word.
 */
const scripted: LLMAdapter = {
  async complete(messages, tools): Promise<LLMCompletion> {
    const last = messages.at(-1)
    if (last?.role === 'tool') return { finishReason: 'stop', content: 'Done.' }
    const names = new Set(tools.map(tool => tool.schema.name))
    const seen = messages.map(message => message.content).join('\n')
    const candidate = /signal ([0-9a-f-]{36}) \[explicit/.exec(seen)
    if (names.has('work_route') && candidate?.[1] && seen.includes('[Desk: an outside request needs your decision]')) {
      return {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'route-1', name: 'work_route', arguments: { decisions: [{ signal_id: candidate[1], outcome: 'accept', title: 'Fix flaky test', scope: 'Fix the flaky test in CI.', ack: 'On it, I will look at the flaky test.' }] } }],
      }
    }
    if (names.has('work_report') && typeof last?.content === 'string' && last.content.includes('[Desk: new message for your Work]')) {
      return {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'report-2', name: 'work_report', arguments: { kind: 'ready', text: 'Addressed the review.', reply: 'Done: renamed the helper in a new commit.' } }],
      }
    }
    if (names.has('work_report') && seen.includes('and open a PR')) {
      return {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'report-1', name: 'work_report', arguments: { kind: 'ready', text: 'Opened a pull request.', reply: 'Opened #8.', pr: `https://github.com/${REPO}/pull/8` } }],
      }
    }
    if (names.has('work_report') && seen.includes('[Desk work ')) {
      return {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'report-1', name: 'work_report', arguments: { kind: 'ready', text: 'Fixed the timer.', reply: 'Fixed: the test waited on a real timer.' } }],
      }
    }
    return { finishReason: 'stop', content: 'Nothing to do.' }
  },
}

/** A server as `tnega server start` composes it: sign-in, the control loop and the Desk on one database. */
async function server() {
  const github = await mockGithub()
  cleanups.push(() => github.close())
  const membersRoot = await mkdtemp(join(tmpdir(), 'tnega-desk-members-'))
  cleanups.push(() => rm(membersRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const root = new Context()
  const hosts = new Map<string, ProjectHost>()
  const extensions = deskProjectExtensions(() => root.get('desk'))
  const hostFor = async (workspace: string): Promise<ProjectHost> => {
    let host = hosts.get(workspace)
    if (!host) {
      host = new ProjectHost({
        workspace, llm: scripted, builtinTools: false, permission: 'workspace-write', approvals: new ApprovalBroker(),
        systemConfig: { projectMemory: { enabled: false } }, extensions,
      })
      hosts.set(workspace, host)
    }
    return host
  }
  cleanups.push(async () => {
    for (const [workspace, host] of hosts) {
      await host.dispose()
      await rm(workspaceProjectStateRoot(workspace), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  await root.plugin(webServer)
  const web = root.get('webServer')
  await root.plugin(accountsPg, { sql: db })
  await root.plugin(accountsRoutes, { membersRoot })
  await root.plugin(effectsPg, { sql: db, intervalMs: 0 })
  const spec: DeskCapabilitySpec = {
    sql: db, passMs: 0, githubApiBase: github.apiBase,
    host: hostFor,
    owner: req => {
      const principal = web.attributes(req).principal
      return principal ? { accountId: principal.accountId, workspace: join(membersRoot, principal.login) } : undefined
    },
    githubToken: async () => 'gh-token',
  }
  await root.plugin(deskCapability, spec)
  cleanups.push(() => root.fiber.dispose())
  const http: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void (async () => {
      if (await web.guard(req, res, url)) return
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route') await match.handler(req, res, url)
      else res.writeHead(404).end()
    })()
  })
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done))
  cleanups.push(() => new Promise<void>(done => http.close(() => done())))
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const accounts = root.get('accounts')
  const signIn = async (login: string, role: 'owner' | 'member'): Promise<string> => {
    await accounts.createAccount({ login, role, password: PASSWORD })
    const reply = await fetch(`${url}/api/auth/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login, password: PASSWORD, token: true }) })
    const body = await reply.json() as { token: string }
    return body.token
  }
  return { root, url, github, signIn, hostFor, membersRoot }
}

it('hears a GitHub mention, runs it as a Work in a thread, and replies on the issue', async () => {
  const { root, url, github, signIn, hostFor, membersRoot } = await server()
  const desk = root.get('desk')
  const mia = await signIn('mia', 'member')
  const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

  // Signed out: no Desk. A member reaches their own, made on first use in their folder.
  expect((await fetch(`${url}/api/desk`)).status).toBe(401)
  const first = await fetch(`${url}/api/desk`, { headers: as(mia) })
  expect(first.status).toBe(200)
  const { desk: record, policy: start } = await first.json() as { desk: { id: string; workspace: string }; policy: { version: number } }
  expect(record.workspace).toBe(join(membersRoot, 'mia'))

  const added = await fetch(`${url}/api/desk/sources`, { method: 'POST', headers: as(mia), body: JSON.stringify({ kind: 'github', config: { repo: REPO, account: 'tnega-bot', apiBase: 'http://evil.example' } }) })
  expect(added.status).toBe(201)
  const { source, hookSecret } = await added.json() as { source: { id: string; hookPath: string; config: Record<string, unknown> }; hookSecret: string }
  expect(source.config).toEqual({ repo: REPO, account: 'tnega-bot' })
  // The person sets who may start work; a stale version or a bad Policy is refused.
  const policy = { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice'], bots: [] } } }
  const put = (body: unknown) => fetch(`${url}/api/desk/policy`, { method: 'PUT', headers: as(mia), body: JSON.stringify(body) })
  expect((await fetch(`${url}/api/desk/policy`, { method: 'PUT', body: JSON.stringify({ policy }) })).status).toBe(401)
  expect((await put({ policy: { ...policy, acceptMode: 'loud' } })).status).toBe(400)
  expect((await put({ policy, expectedVersion: 5 })).status).toBe(409)
  const saved = await put({ policy, expectedVersion: start.version })
  expect(saved.status).toBe(200)
  expect(await saved.json()).toMatchObject({ policy: { version: start.version + 1, savedBy: expect.any(String), body: { sources: { [source.id]: { allowed: ['alice'] } } } } })
  expect((await put({ policy, expectedVersion: start.version })).status).toBe(409)
  // Nothing was forecast yet; a review of an unknown Decision or a bad body is refused.
  const forecast = await fetch(`${url}/api/desk/forecast`, { headers: as(mia) })
  expect(forecast.status).toBe(200)
  expect(await forecast.json()).toMatchObject({ forecasts: [], summary: { total: 0, reviewed: 0 } })
  expect((await fetch(`${url}/api/desk/forecast?since=soon`, { headers: as(mia) })).status).toBe(400)
  const review = (id: string, body: unknown) => fetch(`${url}/api/desk/forecast/${id}/review`, { method: 'POST', headers: as(mia), body: JSON.stringify(body) })
  expect((await review('nope', { right: 'yes' })).status).toBe(400)
  expect((await review('nope', { right: true })).status).toBe(404)

  // GitHub delivers a mention, twice (a redelivery), with no sign-in: the hook id and signature are the check.
  const webhook = commentWebhook(hookSecret, { repo: REPO, number: 7, login: 'alice', body: '@tnega-bot the CI test is flaky, please fix', id: 77 })
  for (let i = 0; i < 2; i += 1) {
    const answer = await fetch(`${url}${source.hookPath}`, { method: 'POST', headers: webhook.headers, body: webhook.body })
    expect(answer.status).toBe(202)
  }

  // The coordinator decides, the Work's thread runs and reports; the Desk replies on the issue.
  await expect.poll(async () => {
    await desk.due()
    return github.comments.map(comment => comment.body)
  }, { timeout: 20_000, interval: 50 }).toEqual(['On it, I will look at the flaky test.', 'Fixed: the test waited on a real timer.'])

  const works = await fetch(`${url}/api/desk/works`, { headers: as(mia) }).then(response => response.json()) as { works: Array<{ stage: string; work: { title: string; ended?: { outcome: string } } }> }
  expect(works.works.map(view => [view.work.title, view.stage, view.work.ended?.outcome])).toEqual([['Fix flaky test', 'ended', 'completed']])

  // The candidate reached the coordinator from the Desk, never as the user; one thread ran the Work;
  // and the coordinator's "Done." after routing stayed out of the person's conversation.
  const project = await (await hostFor(record.workspace)).mount(record.id)
  const timeline = await project.box.timeline()
  const signals = timeline.filter(envelope => envelope.kind === 'signal')
  expect(signals).toHaveLength(1)
  expect(signals[0]?.sender).toEqual({ kind: 'agent', id: DESK_SENDER })
  expect(timeline.filter(envelope => envelope.kind === 'dispatch')).toHaveLength(1)
  expect(timeline.filter(envelope => envelope.kind === 'agent-reply' && envelope.placement.kind === 'main')).toEqual([])
  const threads = (await project.threads.list()).filter(thread => thread.parentId)
  expect(threads.map(thread => thread.label)).toEqual(['Fix flaky test'])
  expect(github.comments.every(comment => comment.authorization === 'Bearer gh-token' && comment.number === 7)).toBe(true)
}, 40_000)

it('gives each signed-in person their own Desk, owners included', async () => {
  const { url, signIn, membersRoot } = await server()
  const owner = await signIn('olga', 'owner')
  const ben = await signIn('ben', 'member')
  const deskOf = async (token: string) => {
    const reply = await fetch(`${url}/api/desk`, { headers: { authorization: `Bearer ${token}` } })
    expect(reply.status).toBe(200)
    return (await reply.json() as { desk: { id: string; workspace: string } }).desk
  }
  const [a, b] = await Promise.all([deskOf(owner), deskOf(ben)])
  // The owner's folder did not exist before: it is made for the Desk.
  expect(a.workspace).toBe(join(membersRoot, 'olga'))
  expect(b.workspace).toBe(join(membersRoot, 'ben'))
  expect(a.id).not.toBe(b.id)
  // Asking again, even twice at once, is the same Desk.
  const again = await Promise.all([deskOf(ben), deskOf(ben)])
  expect(again.map(desk => desk.id)).toEqual([b.id, b.id])
  // A member still cannot reach the rest of the owners' API.
  expect((await fetch(`${url}/api/terminals`, { headers: { authorization: `Bearer ${ben}` } })).status).toBe(403)
}, 40_000)

it('takes a review on the Work\'s pull request straight to its thread, and ends the Work when the pull request merges', async () => {
  const { root, url, github, signIn, hostFor } = await server()
  const desk = root.get('desk')
  const nora = await signIn('nora', 'member')
  const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })
  const { desk: record, policy } = await fetch(`${url}/api/desk`, { headers: as(nora) }).then(response => response.json()) as { desk: { id: string; workspace: string }; policy: { version: number } }
  const added = await fetch(`${url}/api/desk/sources`, { method: 'POST', headers: as(nora), body: JSON.stringify({ kind: 'github', config: { repo: REPO, account: 'tnega-bot' } }) })
  const { source, hookSecret } = await added.json() as { source: { id: string; hookPath: string }; hookSecret: string }
  await fetch(`${url}/api/desk/policy`, { method: 'PUT', headers: as(nora), body: JSON.stringify({ expectedVersion: policy.version, policy: { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice'], bots: [] } } } }) })
  const deliver = async (hook: { headers: Record<string, string>; body: Buffer }) => {
    const answer = await fetch(`${url}${source.hookPath}`, { method: 'POST', headers: hook.headers, body: hook.body })
    expect(answer.status).toBe(202)
  }
  const pull = { id: 5008, number: 8, title: 'Fix typo', html_url: `https://github.com/${REPO}/pull/8`, user: { login: 'tnega-bot', type: 'User' } }

  await deliver(commentWebhook(hookSecret, { repo: REPO, number: 9, login: 'alice', body: '@tnega-bot fix the typo in README and open a PR' }))
  await expect.poll(async () => {
    await desk.due()
    return github.comments.map(comment => comment.body)
  }, { timeout: 20_000, interval: 50 }).toEqual(['On it, I will look at the flaky test.', 'Opened #8.'])
  const [opened] = await desk.works(record.id)
  expect(opened?.stage).toBe('you.review')

  // A reviewer asks for a change on the pull request: the thread answers, with no coordinator turn.
  await deliver(eventWebhook(hookSecret, 'pull_request_review', {
    action: 'submitted', repository: { full_name: REPO }, pull_request: pull,
    review: { id: 61, body: 'Please rename the helper.', state: 'changes_requested', submitted_at: new Date().toISOString(), user: { login: 'bob', type: 'User' } },
  }))
  await expect.poll(async () => {
    await desk.due()
    return github.comments.map(comment => comment.body).at(-1)
  }, { timeout: 20_000, interval: 50 }).toBe('Done: renamed the helper in a new commit.')
  const project = await (await hostFor(record.workspace)).mount(record.id)
  const timeline = await project.box.timeline()
  expect(timeline.filter(envelope => envelope.kind === 'signal' && envelope.placement.kind === 'main')).toHaveLength(1)
  expect(timeline.filter(envelope => envelope.kind === 'dispatch')).toHaveLength(1)

  // Merged: the Work ends as merged.
  await deliver(eventWebhook(hookSecret, 'pull_request', {
    action: 'closed', repository: { full_name: REPO }, pull_request: { ...pull, merged: true, merged_at: new Date().toISOString() }, sender: { login: 'alice', type: 'User' },
  }))
  await expect.poll(async () => {
    await desk.due()
    return (await desk.works(record.id))[0]?.work.ended?.outcome
  }, { timeout: 20_000, interval: 50 }).toBe('merged')
}, 60_000)

it('lets the person open, tell, stop and rerun a Work over HTTP, and only their own', async () => {
  const { root, url, signIn } = await server()
  const desk = root.get('desk')
  const olaf = await signIn('olaf', 'member')
  const pia = await signIn('pia', 'member')
  const as = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })
  const { desk: record, policy } = await fetch(`${url}/api/desk`, { headers: as(olaf) }).then(response => response.json()) as { desk: { id: string }; policy: { version: number } }
  const { source, hookSecret } = await fetch(`${url}/api/desk/sources`, { method: 'POST', headers: as(olaf), body: JSON.stringify({ kind: 'github', config: { repo: REPO, account: 'tnega-bot' } }) })
    .then(response => response.json()) as { source: { id: string; hookPath: string }; hookSecret: string }
  await fetch(`${url}/api/desk/policy`, { method: 'PUT', headers: as(olaf), body: JSON.stringify({ expectedVersion: policy.version, policy: { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice'], bots: [] } } } }) })
  const hook = commentWebhook(hookSecret, { repo: REPO, number: 11, login: 'alice', body: '@tnega-bot fix the flaky test' })
  expect((await fetch(`${url}${source.hookPath}`, { method: 'POST', headers: hook.headers, body: hook.body })).status).toBe(202)
  await expect.poll(async () => {
    await desk.due()
    return (await desk.works(record.id))[0]?.stage
  }, { timeout: 20_000, interval: 50 }).toBe('ended')
  const workId = (await desk.works(record.id))[0]?.work.id ?? ''
  const post = (token: string, path: string, body: unknown = {}) => fetch(`${url}/api/desk${path}`, { method: 'POST', headers: as(token), body: JSON.stringify(body) })

  const page = await fetch(`${url}/api/desk/works/${workId}`, { headers: as(olaf) })
  expect(page.status).toBe(200)
  expect(await page.json()).toMatchObject({ work: { work: { id: workId }, origin: { actor: { id: 'alice' }, text: '@tnega-bot fix the flaky test' }, topics: [{ externalKey: 'issue/11' }] } })
  // Another member's Desk has no such Work.
  expect((await fetch(`${url}/api/desk/works/${workId}`, { headers: as(pia) })).status).toBe(404)
  expect((await post(pia, `/works/${workId}/stop`)).status).toBe(404)

  const told = await post(olaf, `/works/${workId}/messages`, { text: 'Please also add a regression test.' })
  expect(told.status).toBe(200)
  expect((await told.json() as { work: { work: { ended?: unknown } } }).work.work.ended).toBeUndefined()
  expect((await post(olaf, `/works/${workId}/messages`, { text: ' ' })).status).toBe(400)
  const stopped = await post(olaf, `/works/${workId}/stop`, { reason: 'enough' })
  expect(await stopped.json()).toMatchObject({ work: { stage: 'ended', work: { ended: { outcome: 'stopped', reason: 'enough' } } } })
  expect((await post(olaf, `/works/${workId}/messages`, { text: 'go on' })).status).toBe(400)
  expect(await (await post(olaf, `/works/${workId}/retry`)).json()).toMatchObject({ work: { work: { inputs: expect.arrayContaining([expect.objectContaining({ kind: 'notice' })]) } } })
  expect((await post(olaf, `/works/${workId}/explode`)).status).toBe(404)
  expect((await post(olaf, '/works/%E0%A4%A/stop')).status).toBe(404)
  expect((await post(olaf, '/works/%00/stop')).status).toBe(404)
  expect((await post(olaf, '/signals/nope/reassess')).status).toBe(404)

  const off = await fetch(`${url}/api/desk/sources/${source.id}`, { method: 'PUT', headers: as(olaf), body: JSON.stringify({ enabled: false }) })
  expect(await off.json()).toMatchObject({ source: { id: source.id, enabled: false } })
  const listed = await fetch(`${url}/api/desk/sources`, { headers: as(olaf) }).then(response => response.json()) as { sources: Array<{ enabled: boolean; hookSecret?: string }> }
  expect(listed.sources.map(entry => [entry.enabled, entry.hookSecret])).toEqual([[false, undefined]])
  expect((await fetch(`${url}/api/desk/sources/${source.id}`, { method: 'PUT', headers: as(pia), body: JSON.stringify({ enabled: true }) })).status).toBe(404)
}, 60_000)
