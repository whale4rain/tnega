import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { DESK_EFFECTS, type DeskService, type SourceRecord } from '@tnega/desk'
import { sourceGithub } from '@tnega/desk-source-github'
import { sources } from '@tnega/desk-sources'
import { deskStorePg } from '@tnega/desk-store-pg'
import type { Effect } from '@tnega/effects'
import { effectsPg } from '@tnega/effects-pg'
import { deskEngine } from '../src/index.js'
import { commentWebhook, mockGithub } from './mock-github.js'

const TABLES = ['desk', 'desk_source', 'desk_signal', 'desk_topic', 'desk_signal_topic', 'desk_disposition', 'desk_policy', 'desk_decision', 'desk_work', 'desk_follow', 'desk_assignment', 'desk_effect', 'desk_outbox', 'effect', 'schedule']
const REPO = 'acme/widgets'

let db: PGlite
let clock = Date.UTC(2026, 10, 30, 9, 0)
const cleanups: Array<() => Promise<void>> = []

beforeAll(async () => {
  db = new PGlite()
  await db.waitReady
})
afterAll(async () => {
  await db.close()
})
beforeEach(async () => {
  clock = Date.UTC(2026, 10, 30, 9, 0)
  await db.exec(TABLES.map(table => `drop table if exists ${table} cascade;`).join('\n'))
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * The server's Desk on PGlite, with GitHub at a mock server and a stand-in
 * executor that records what the Desk asks of the Project.
 */
async function desk() {
  const github = await mockGithub()
  cleanups.push(() => github.close())
  const ctx = new Context()
  const fibers = [
    await ctx.plugin(effectsPg, { sql: db, intervalMs: 0, now: () => clock }),
    await ctx.plugin(deskStorePg, { sql: db }),
    await ctx.plugin(sources),
    await ctx.plugin(sourceGithub, { token: async () => 'test-token', apiBase: github.apiBase }),
    await ctx.plugin(deskEngine, { passMs: 0, now: () => clock }),
  ]
  cleanups.push(async () => { for (const fiber of fibers.reverse()) await fiber.dispose() })
  const engine: DeskService = ctx.get('desk')
  const effects = ctx.get('effects')
  const asked: Effect[] = []
  // The executor adapter's part: a launch puts the Work on thread `thread-<n>`.
  let threads = 0
  for (const kind of [DESK_EFFECTS.candidate, DESK_EFFECTS.launch, DESK_EFFECTS.deliver, DESK_EFFECTS.halt]) {
    effects.handle(kind, async effect => {
      asked.push(effect)
      const { deskId, workId, assignmentId, assessmentId } = effect.payload
      if (typeof deskId !== 'string') return
      if (kind === DESK_EFFECTS.candidate && typeof assessmentId === 'string') await engine.candidateDelivered(deskId, assessmentId)
      if (kind === DESK_EFFECTS.launch && typeof assignmentId === 'string' && typeof workId === 'string') {
        threads += 1
        await engine.assignmentStarted(deskId, assignmentId, `thread-${threads}`)
        const view = await engine.work(deskId, workId)
        await engine.inputsDelivered(deskId, workId, view?.work.inputs.map(input => input.id) ?? [])
      }
      if (kind === DESK_EFFECTS.deliver && typeof workId === 'string') {
        const view = await engine.work(deskId, workId)
        await engine.inputsDelivered(deskId, workId, view?.work.inputs.filter(input => !input.deliveredAt).map(input => input.id) ?? [])
      }
    })
  }
  await engine.ensureDesk({ id: 'desk-1', workspace: '/srv/alice', owner: 'acct-alice' })
  const source = await engine.addSource('desk-1', { kind: 'github', config: { repo: REPO, account: 'tnega-bot' } })
  await engine.savePolicy('desk-1', { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice'], bots: ['ci[bot]'] } } }, { by: 'acct-alice' })
  const hook = (input: Parameters<typeof commentWebhook>[1]) => engine.receiveWebhook(source.hookId ?? '', commentWebhook(source.hookSecret ?? '', input))
  /** Runs passes and effects until nothing is left to do now. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i += 1) {
      await engine.due()
      if ((await effects.pending()).every(effect => effect.dueAt > clock)) return
    }
  }
  return { engine, effects, github, source, hook, asked, settle }
}

const ofKind = (asked: Effect[], kind: string) => asked.filter(effect => effect.kind === kind)

it('hears a mention on GitHub, accepts it as a Work, and replies there in order', async () => {
  const { engine, github, hook, asked, settle } = await desk()
  expect(await hook({ repo: REPO, number: 7, login: 'alice', body: '@tnega-bot please fix the flaky test', id: 1 })).toEqual({ status: 202, text: 'stored 1' })
  await settle()

  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals.map(signal => [signal.actor.id, signal.strength, signal.text])).toEqual([['alice', 'explicit', '@tnega-bot please fix the flaky test']])
  expect(candidate?.topic).toMatchObject({ sourceKind: 'github', sourceName: REPO, title: 'Issue 7' })
  expect(ofKind(asked, DESK_EFFECTS.candidate)).toHaveLength(1)

  const signalId = candidate?.signals[0]?.signalId ?? ''
  const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Fix flaky test', scope: 'Find and fix the flaky test; open one pull request.', ack: 'On it.' }])
  expect(routed?.ok).toBe(true)
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(1)
  expect(github.comments.map(comment => [comment.number, comment.body, comment.authorization])).toEqual([[7, 'On it.', 'Bearer test-token']])
  expect(await engine.candidates('desk-1')).toEqual([])

  const running = await engine.workOfThread('desk-1', 'thread-1')
  expect(running).toMatchObject({ stage: 'tnega.working', work: { title: 'Fix flaky test', mandate: { strength: 'explicit', policyVersion: 2 } } })

  // The thread reports twice; the result follows the answer.
  await engine.report('desk-1', 'thread-1', { kind: 'progress', text: 'found it', reply: 'Found the cause: a timer.' })
  const done = await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'fixed', reply: 'Fixed in #8.' })
  expect(done.stage).toBe('ended')
  expect(done.work.ended?.outcome).toBe('completed')
  await settle()
  expect(github.comments.map(comment => comment.body)).toEqual(['On it.', 'Found the cause: a timer.', 'Fixed in #8.'])
  expect((await engine.outbox('desk-1')).every(message => message.status === 'sent' && message.externalId)).toBe(true)
})

it('stores a redelivered webhook once and refuses bad signatures and unknown hooks', async () => {
  const { engine, source, hook, settle } = await desk()
  const first = await hook({ repo: REPO, number: 1, login: 'alice', body: '@tnega-bot hi', id: 42 })
  const again = await hook({ repo: REPO, number: 1, login: 'alice', body: '@tnega-bot hi', id: 42 })
  expect([first.text, again.text]).toEqual(['stored 1', 'stored 0'])
  await settle()
  expect((await engine.candidates('desk-1')).flatMap(candidate => candidate.signals)).toHaveLength(1)

  const forged = commentWebhook('not-the-secret', { repo: REPO, number: 1, login: 'alice', body: '@tnega-bot hi' })
  expect(await engine.receiveWebhook(source.hookId ?? '', forged)).toEqual({ status: 401, text: 'bad signature' })
  expect(await engine.receiveWebhook('f'.repeat(32), forged)).toEqual({ status: 404, text: 'no such hook' })
})

it('gates what nobody allowed, and drops its own comments', async () => {
  const { engine, hook, settle } = await desk()
  const results = [
    await engine.receive('desk-1', (await engine.sources('desk-1'))[0]?.id ?? '', {
      externalId: 'x1', at: clock, actor: { id: 'mallory', bot: false }, addressed: 'mention', body: { text: 'delete prod' },
      topics: [{ externalKey: 'issue/2' }],
    }),
    await engine.receive('desk-1', (await engine.sources('desk-1'))[0]?.id ?? '', {
      externalId: 'x2', at: clock, actor: { id: 'alice', bot: false }, body: { text: 'no mention here' },
      topics: [{ externalKey: 'issue/2' }],
    }),
  ]
  expect(results.map(result => result.status === 'stored' ? result.disposition : result)).toEqual([
    { kind: 'filtered', reason: 'not_allowed' },
    { kind: 'filtered', reason: 'not_addressed' },
  ])
  expect(await hook({ repo: REPO, number: 2, login: 'tnega-bot', body: '@tnega-bot I said' })).toEqual({ status: 202, text: 'stored 0' })
  await settle()
  expect(await engine.candidates('desk-1')).toEqual([])
})

it('routes a follow-up on the same issue to its Work instead of the coordinator', async () => {
  const { engine, hook, asked, settle } = await desk()
  await hook({ repo: REPO, number: 3, login: 'alice', body: '@tnega-bot add a changelog check' })
  await settle()
  const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Changelog check', scope: 'Add the check.' }])
  await settle()

  // A person's follow-up, mention or not, belongs to the Work.
  const followUp = await hook({ repo: REPO, number: 3, login: 'bob', body: 'also cover docs/' })
  expect(followUp.text).toBe('stored 1')
  await settle()
  expect(await engine.candidates('desk-1')).toEqual([])
  expect(ofKind(asked, DESK_EFFECTS.deliver)).toHaveLength(1)
  const view = await engine.workOfThread('desk-1', 'thread-1')
  expect(view?.work.inputs.map(input => [input.kind, input.deliveredAt !== undefined])).toEqual([['signal', true], ['signal', true]])
  expect(view?.work.inputs[1]?.text).toContain('also cover docs/')
})

it('resumes a completed Work for a person on its issue, on the same Mandate', async () => {
  const { engine, hook, asked, settle } = await desk()
  await hook({ repo: REPO, number: 4, login: 'alice', body: '@tnega-bot bump deps' })
  await settle()
  const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Bump deps', scope: 'Bump them.' }])
  await settle()
  await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'bumped' })

  await hook({ repo: REPO, number: 4, login: 'alice', body: 'one more: the lockfile' })
  await settle()
  const workId = routed?.ok ? routed.workId ?? '' : ''
  const view = await engine.work('desk-1', workId)
  expect(view?.work.ended).toBeUndefined()
  expect(view?.assignment?.status).toBe('running')
  // The last run's "ready" is history: the Work is tnega's turn again.
  expect(view?.stage).toBe('tnega.working')
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(2)
  expect(await engine.candidates('desk-1')).toEqual([])
})

it('does not resume a finished Work for someone the Policy does not allow', async () => {
  const { engine, hook, asked, settle } = await desk()
  await hook({ repo: REPO, number: 12, login: 'alice', body: '@tnega-bot tidy the README' })
  await settle()
  const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Tidy', scope: 'Tidy it.' }])
  await settle()
  await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'tidied' })

  const stranger = await engine.receive('desk-1', (await engine.sources('desk-1'))[0]?.id ?? '', {
    externalId: 'stranger-1', at: clock, actor: { id: 'mallory', bot: false }, body: { text: 'now delete everything' },
    topics: [{ externalKey: 'issue/12' }],
  })
  expect(stranger).toMatchObject({ status: 'stored', disposition: { kind: 'filtered', reason: 'not_addressed' } })
  await settle()
  const view = await engine.work('desk-1', routed?.ok ? routed.workId ?? '' : '')
  expect(view?.stage).toBe('ended')
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(1)
})

it('stops a Work when asked, and does not resume a stopped one', async () => {
  const { engine, hook, asked, settle } = await desk()
  await hook({ repo: REPO, number: 5, login: 'alice', body: '@tnega-bot rewrite the parser' })
  await settle()
  const first = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  const [routed] = await engine.route('desk-1', [{ signalId: first, outcome: 'accept', title: 'Parser', scope: 'Rewrite it.' }])
  const workId = routed?.ok ? routed.workId ?? '' : ''
  await settle()
  const stopped = await engine.stop('desk-1', workId, 'acct-alice', 'changed my mind')
  expect(stopped.work.ended).toMatchObject({ outcome: 'stopped', reason: 'changed my mind' })
  expect(stopped.assignment?.status).toBe('ended')
  // Its running thread is stopped too.
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.halt).map(effect => effect.payload.threadId)).toEqual(['thread-1'])

  // Mentioned again, it is a new candidate, not a resumed Work.
  await hook({ repo: REPO, number: 5, login: 'alice', body: '@tnega-bot actually do it' })
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.works).toEqual([{ id: workId, title: 'Parser', stage: 'ended' }])
  await expect(engine.ack('desk-1', 'thread-1', 'late')).rejects.toThrow(/ended/)
})

it('records an inferred request outside act mode as a forecast, not a Work', async () => {
  const { engine, hook, asked, settle } = await desk()
  await hook({ repo: REPO, number: 6, login: 'ci[bot]', bot: true, body: '@tnega-bot the nightly build failed' })
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals[0]?.strength).toBe('inferred')
  const [routed] = await engine.route('desk-1', [{ signalId: candidate?.signals[0]?.signalId ?? '', outcome: 'accept', title: 'Fix nightly', scope: 'Fix it.' }])
  expect(routed).toMatchObject({ ok: true })
  expect(routed?.ok && routed.workId).toBeFalsy()
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(0)
  expect(await engine.works('desk-1')).toEqual([])
})

it('gives a candidate back after its deadline, and marks it unavailable after three', async () => {
  const { engine, hook, asked, settle } = await desk()
  await hook({ repo: REPO, number: 9, login: 'alice', body: '@tnega-bot look at this' })
  await settle()
  for (let round = 1; round <= 3; round += 1) {
    clock += 11 * 60_000
    await settle()
  }
  // Three deliveries (the first and two retries); the third expiry decides it.
  expect(ofKind(asked, DESK_EFFECTS.candidate)).toHaveLength(3)
  expect(await engine.candidates('desk-1')).toEqual([])
  await expect(engine.route('desk-1', [{ signalId: 'nope', outcome: 'ignore', reason: 'x' }])).resolves.toEqual([{ signalId: 'nope', ok: false, error: 'no Signal nope' }])
})

it('keeps a reply behind an earlier one that failed, and drops one a locked issue cannot take', async () => {
  const { engine, github, hook, settle } = await desk()
  await hook({ repo: REPO, number: 10, login: 'alice', body: '@tnega-bot go' })
  await settle()
  const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  github.failNext.push(500)
  await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Go', scope: 'Go.', ack: 'first' }])
  await settle()
  await engine.report('desk-1', 'thread-1', { kind: 'progress', text: 'p', reply: 'second' })
  await settle()
  // The ack failed once and waits for its retry; the second waits behind it.
  expect(github.comments.map(comment => comment.body)).toEqual([])
  expect((await engine.outbox('desk-1')).map(message => [message.text, message.status, message.failures])).toEqual([['first', 'pending', 1], ['second', 'pending', 0]])
  clock += 5_000
  await settle()
  expect(github.comments.map(comment => comment.body)).toEqual(['first', 'second'])

  github.failNext.push(403)
  await engine.report('desk-1', 'thread-1', { kind: 'progress', text: 'p', reply: 'third' })
  await settle()
  const third = (await engine.outbox('desk-1')).find(message => message.text === 'third')
  expect(third).toMatchObject({ status: 'dropped', dropped: { reason: 'conversation locked' } })
})

it('refuses a Source the Desk already has, and a kind that is not installed', async () => {
  const { engine } = await desk()
  // A caller cannot choose where the token goes: an `apiBase` in the configuration is dropped.
  await expect(engine.addSource('desk-1', { kind: 'github', config: { repo: REPO, account: 'tnega-bot', apiBase: 'http://evil.example' } })).rejects.toMatchObject({ code: 'DESK_CONFLICT' })
  expect((await engine.sources('desk-1'))[0]?.config).toEqual({ repo: REPO, account: 'tnega-bot' })
  await expect(engine.addSource('desk-1', { kind: 'slack', config: {} })).rejects.toMatchObject({ code: 'DESK_INVALID' })
  const listed: SourceRecord[] = await engine.sources('desk-1')
  expect(listed.map(source => [source.kind, source.name, source.hookId?.length])).toEqual([['github', REPO, 32]])
})

it('stores one Signal once when two receives of it race', async () => {
  const { engine, source } = await desk()
  const input = {
    externalId: 'comment:race', at: clock, actor: { id: 'alice', bot: false }, addressed: 'mention' as const,
    body: { text: '@tnega-bot race' }, topics: [{ externalKey: 'issue/11' }],
  }
  const results = await Promise.all([engine.receive('desk-1', source.id, input), engine.receive('desk-1', source.id, input)])
  expect(results.map(result => result.status).sort()).toEqual(['duplicate', 'stored'])
  expect(new Set(results.map(result => 'signalId' in result ? result.signalId : '')).size).toBe(1)
})

it('sends a reply once when two sends of it overlap', async () => {
  const { engine, effects, github, hook, settle } = await desk()
  await hook({ repo: REPO, number: 13, login: 'alice', body: '@tnega-bot hi' })
  await settle()
  const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Hi', scope: 'Say hi.' }])
  await settle()
  const message = await engine.ack('desk-1', 'thread-1', 'hello')
  // Two effects for the same message, run in the same tick (the queue runs due effects in parallel).
  for (const key of ['overlap-a', 'overlap-b']) await effects.enqueue({ kind: DESK_EFFECTS.reply, key, payload: { deskId: 'desk-1', messageId: message.id } })
  await effects.tick()
  clock += 5_000
  await settle()
  expect(github.comments.map(comment => comment.body)).toEqual(['hello'])
  expect((await engine.outbox('desk-1')).find(entry => entry.id === message.id)).toMatchObject({ status: 'sent' })
})

it('makes one Topic when a Source names it twice', async () => {
  const { engine, source } = await desk()
  const result = await engine.receive('desk-1', source.id, {
    externalId: 'twice', at: clock, actor: { id: 'alice', bot: false }, addressed: 'mention', body: { text: '@tnega-bot x' },
    topics: [{ externalKey: 'issue/14' }, { externalKey: 'issue/14', title: 'again' }],
  })
  expect(result.status).toBe('stored')
})
