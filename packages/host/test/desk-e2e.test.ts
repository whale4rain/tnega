import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import type { LLMAdapter, LLMCompletion } from '@tnega/agent'
import { ApprovalBroker } from '@tnega/approval-host'
import { Context } from '@tnega/core'
import type { DeskService } from '@tnega/desk'
import { deskEngine } from '@tnega/desk-engine'
import { deskRoutes } from '@tnega/desk-routes'
import { sourceGithub } from '@tnega/desk-source-github'
import { sources } from '@tnega/desk-sources'
import { deskStorePg } from '@tnega/desk-store-pg'
import { effectsPg } from '@tnega/effects-pg'
import { workspaceProjectStateRoot } from '@tnega/home'
import { ProjectHost } from '@tnega/project-host'
import { deskRouteTools } from '@tnega/tool-desk-route'
import { workTools } from '@tnega/tool-work'
import { webServer } from '@tnega/web-kit'
import { DESK_SENDER, deskThreads } from '@tnega/desk-threads'
import { commentWebhook, mockGithub } from '../../desk/desk-engine/test/mock-github.js'

const REPO = 'acme/widgets'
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
 * ready with a reply. After a tool result it ends its turn.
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
    if (names.has('work_report') && seen.includes('[Desk work ')) {
      return {
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'report-1', name: 'work_report', arguments: { kind: 'ready', text: 'Fixed the timer.', reply: 'Fixed: the test waited on a real timer.' } }],
      }
    }
    return { finishReason: 'stop', content: 'Nothing to do.' }
  },
}

async function listen(ctx: Context): Promise<{ url: string; server: Server }> {
  const web = ctx.get('webServer')
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void (async () => {
      if (await web.guard(req, res, url)) return
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route') await match.handler(req, res, url)
      else res.writeHead(404).end()
    })()
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server }
}

it('hears a GitHub mention, runs it as a Work in a thread, and replies on the issue', async () => {
  const github = await mockGithub()
  cleanups.push(() => github.close())
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-desk-e2e-'))
  cleanups.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  cleanups.push(() => rm(workspaceProjectStateRoot(workspace), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

  // The server's root scope: control loop, Desk store and engine, GitHub, routes.
  const root = new Context()
  const fibers = [
    await root.plugin(effectsPg, { sql: db, intervalMs: 0 }),
    await root.plugin(deskStorePg, { sql: db }),
    await root.plugin(sources),
    await root.plugin(sourceGithub, { token: async () => 'gh-token' }),
    await root.plugin(deskEngine, { passMs: 0 }),
    await root.plugin(webServer),
  ]
  cleanups.push(async () => { for (const fiber of fibers.reverse()) await fiber.dispose() })
  const desk: DeskService = root.get('desk')
  const host = new ProjectHost({
    workspace, llm: scripted, builtinTools: false, permission: 'workspace-write', approvals: new ApprovalBroker(),
    systemConfig: { projectMemory: { enabled: false } },
    extensions: [deskRouteTools(desk), workTools(desk)],
  })
  cleanups.push(() => host.dispose())

  // The person's Desk: a project of kind desk, a GitHub Source, and who may ask.
  const record = await host.create({ name: 'Desk', kind: 'desk' })
  expect(record.kind).toBe('desk')
  await desk.ensureDesk({ id: record.id, workspace, owner: 'acct-alice' })
  fibers.push(await root.plugin(deskThreads, { host: async () => host }))
  fibers.push(await root.plugin(deskRoutes, { deskFor: async () => record.id }))
  const { url, server } = await listen(root)
  cleanups.push(() => new Promise<void>(done => server.close(() => done())))

  const added = await fetch(`${url}/api/desk/sources`, { method: 'POST', body: JSON.stringify({ kind: 'github', config: { repo: REPO, account: 'tnega-bot', apiBase: github.apiBase } }) })
  expect(added.status).toBe(201)
  const { source, hookSecret } = await added.json() as { source: { id: string; hookPath: string }; hookSecret: string }
  await desk.savePolicy(record.id, { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice'], bots: [] } } }, { by: 'acct-alice' })

  // GitHub delivers a mention, twice (a redelivery).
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

  const works = await fetch(`${url}/api/desk/works`).then(response => response.json()) as { works: Array<{ stage: string; work: { title: string; ended?: { outcome: string } } }> }
  expect(works.works.map(view => [view.work.title, view.stage, view.work.ended?.outcome])).toEqual([['Fix flaky test', 'ended', 'completed']])

  // The candidate reached the coordinator from the Desk, never as the user; one thread ran the Work.
  const project = await host.mount(record.id)
  const timeline = await project.box.timeline()
  const signals = timeline.filter(envelope => envelope.kind === 'signal')
  expect(signals).toHaveLength(1)
  expect(signals[0]?.sender).toEqual({ kind: 'agent', id: DESK_SENDER })
  expect(timeline.filter(envelope => envelope.kind === 'dispatch')).toHaveLength(1)
  const threads = (await project.threads.list()).filter(thread => thread.parentId)
  expect(threads.map(thread => thread.label)).toEqual(['Fix flaky test'])
  expect(github.comments.every(comment => comment.authorization === 'Bearer gh-token' && comment.number === 7)).toBe(true)
}, 40_000)
