import { createHmac } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { DESK_EFFECTS, type DeskService, type SourceRecord } from '@tnega/desk'
import { sourceGithub } from '@tnega/desk-source-github'
import { sourceSlack } from '@tnega/desk-source-slack'
import { sources } from '@tnega/desk-sources'
import { deskStorePg } from '@tnega/desk-store-pg'
import type { Effect } from '@tnega/effects'
import { effectsPg } from '@tnega/effects-pg'
import { deskEngine } from '../src/index.js'
import { commentWebhook, eventWebhook, mockGithub } from './mock-github.js'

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
  // Slack's Web API, answered in place: what was posted, and with which token.
  const slack: Array<{ url: string; auth: string | null; body: unknown }> = []
  const slackFetch: typeof fetch = async (url, init) => {
    slack.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ ok: true, ts: `1764842${slack.length}00.000100` }), { headers: { 'content-type': 'application/json' } })
  }
  cleanups.push(() => github.close())
  const ctx = new Context()
  const fibers = [
    await ctx.plugin(effectsPg, { sql: db, intervalMs: 0, now: () => clock }),
    await ctx.plugin(deskStorePg, { sql: db }),
    await ctx.plugin(sources),
    await ctx.plugin(sourceGithub, { token: async () => 'test-token', apiBase: github.apiBase }),
    await ctx.plugin(sourceSlack, { token: async () => 'xoxb-test', fetch: slackFetch, now: () => clock }),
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
  const event = (name: string, payload: Record<string, unknown>) => engine.receiveWebhook(source.hookId ?? '', eventWebhook(source.hookSecret ?? '', name, { repository: { full_name: REPO }, ...payload }))
  /** Accepts the mention on an issue as a Work; its thread is the next `thread-<n>`. */
  const accepted = async (number: number, body: string, title: string): Promise<string> => {
    await hook({ repo: REPO, number, login: 'alice', body })
    await settle()
    const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
    const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title, scope: `${title}.` }])
    await settle()
    if (!routed?.ok || !routed.workId) throw new Error('not accepted')
    return routed.workId
  }
  return { engine, effects, github, slack, source, hook, event, accepted, asked, settle }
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

it('records an inferred request outside act mode as a forecast under a written rule, not a Work', async () => {
  const { engine, hook, source, asked, settle } = await desk()
  const rule = { id: 'nightly', text: 'Fix a failing nightly build', enabled: true }
  await engine.savePolicy('desk-1', { acceptMode: 'observe', rules: [rule], sources: { [source.id]: { allowed: ['alice'], bots: ['ci[bot]'] } } }, { by: 'acct-alice' })
  await hook({ repo: REPO, number: 6, login: 'ci[bot]', bot: true, body: '@tnega-bot the nightly build failed' })
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals[0]?.strength).toBe('inferred')
  expect(candidate?.rules).toEqual([{ id: 'nightly', text: 'Fix a failing nightly build' }])
  const signalId = candidate?.signals[0]?.signalId ?? ''

  // Nobody asked: without a rule that applies, it cannot be accepted.
  const [refused] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Fix nightly', scope: 'Fix it.' }])
  expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/written rule/) })
  const [unknown] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Fix nightly', scope: 'Fix it.', judgements: [{ ruleId: 'nope', applies: true, why: 'x' }] }])
  expect(unknown).toMatchObject({ ok: false, error: expect.stringMatching(/no rule nope/) })

  const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Fix nightly', scope: 'Fix it.', judgements: [{ ruleId: 'nightly', applies: true, why: 'the nightly failed' }] }])
  expect(routed).toMatchObject({ ok: true })
  expect(routed?.ok && routed.workId).toBeFalsy()
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(0)
  expect(await engine.works('desk-1')).toEqual([])

  // The Forecast shows it, and the person says it was right.
  const { forecasts, summary } = await engine.forecasts('desk-1')
  expect(forecasts.map(entry => [entry.decision.would?.title, entry.signal?.actor.id, entry.decision.judgements?.[0]?.ruleId])).toEqual([['Fix nightly', 'ci[bot]', 'nightly']])
  expect(summary).toMatchObject({ total: 1, reviewed: 0, rules: [{ ruleId: 'nightly', forecasts: 1, right: 0, wrong: 0 }] })
  const decisionId = forecasts[0]?.decision.id ?? ''
  expect((await engine.reviewForecast('desk-1', decisionId, { right: true, by: 'acct-alice', note: 'yes' })).review).toMatchObject({ right: true, note: 'yes' })
  expect((await engine.forecasts('desk-1')).summary).toMatchObject({ reviewed: 1, right: 1, rules: [{ right: 1 }] })
  expect((await engine.forecasts('desk-1', { since: clock + 1 })).forecasts).toEqual([])
  await expect(engine.reviewForecast('desk-1', 'nope', { right: false, by: 'x' })).rejects.toThrow(/no Decision/)
})

it('acts on an inferred request in act mode under its rule, and tells the Work once when that rule changes', async () => {
  const { engine, hook, source, settle } = await desk()
  const rule = { id: 'nightly', text: 'Fix a failing nightly build', enabled: true }
  const policy = (acceptMode: 'observe' | 'act', rules = [rule], allowed = ['alice']) => ({ acceptMode, rules, sources: { [source.id]: { allowed, bots: ['ci[bot]'] } } })
  await engine.savePolicy('desk-1', policy('act'), { by: 'acct-alice' })
  await hook({ repo: REPO, number: 7, login: 'ci[bot]', bot: true, body: '@tnega-bot the nightly build failed' })
  await settle()
  const signalId = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Fix nightly', scope: 'Fix it.', judgements: [{ ruleId: 'nightly', applies: true, why: 'it failed' }] }])
  const workId = routed?.ok ? routed.workId ?? '' : ''
  expect((await engine.work('desk-1', workId))?.work.mandate).toMatchObject({ strength: 'inferred', rules: ['nightly'] })
  // An explicit Work alongside, from alice.
  await hook({ repo: REPO, number: 8, login: 'alice', body: '@tnega-bot tidy the docs' })
  await settle()
  const other = (await engine.candidates('desk-1'))[0]?.signals[0]?.signalId ?? ''
  const [second] = await engine.route('desk-1', [{ signalId: other, outcome: 'accept', title: 'Docs', scope: 'Tidy.' }])
  const docsId = second?.ok ? second.workId ?? '' : ''
  await settle()

  const notices = async (id: string) => (await engine.work('desk-1', id))?.work.inputs.filter(input => input.kind === 'notice') ?? []
  // A change that bears on neither Work: no notice.
  await engine.savePolicy('desk-1', { ...policy('act'), rules: [rule, { id: 'docs', text: 'Keep docs tidy', enabled: true }] }, { by: 'acct-alice' })
  expect(await notices(workId)).toEqual([])
  // The rule the inferred Work relies on now says something else: one notice, to that Work only.
  await engine.savePolicy('desk-1', policy('act', [{ ...rule, text: 'Fix a failing nightly build, but never touch release branches' }]), { by: 'acct-alice' })
  expect((await notices(workId)).map(input => input.text)).toEqual([expect.stringContaining('rule nightly, which this Work relies on, now reads: Fix a failing nightly build, but never touch release branches')])
  expect(await notices(docsId)).toEqual([])
  // Alice taken off the allowed list: her Work hears about it, once.
  await engine.savePolicy('desk-1', policy('act', [{ ...rule, text: 'Fix a failing nightly build, but never touch release branches' }], []), { by: 'acct-alice' })
  expect((await notices(docsId)).map(input => input.text)).toEqual([expect.stringContaining('alice, who asked for this Work, may no longer start work')])
  expect(await notices(workId)).toHaveLength(1)
})

it('gates a handed-back request again when its writer is no longer allowed', async () => {
  const { engine, hook, source, accepted, settle } = await desk()
  const workId = await accepted(14, '@tnega-bot fix the footer', 'Footer')
  await hook({ repo: REPO, number: 14, login: 'alice', body: 'also redo the whole header' })
  await settle()
  const signalId = (await engine.work('desk-1', workId))?.work.inputs.at(-1)?.signalId ?? ''
  expect(await engine.handBack('desk-1', 'thread-1', signalId, 'the header is its own work')).toMatchObject({ kind: 'queued', handedBack: { workId } })
  // Still allowed after an unrelated change: it keeps its place and its mark.
  await engine.savePolicy('desk-1', { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice', 'bob'], bots: ['ci[bot]'] } } }, { by: 'acct-alice' })
  await settle()
  expect((await engine.candidates('desk-1'))[0]?.signals[0]).toMatchObject({ signalId, handedBack: { workId } })
  // Alice is taken off the list: the hand-back does not carry her past the Gate.
  await engine.savePolicy('desk-1', { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['bob'], bots: ['ci[bot]'] } } }, { by: 'acct-alice' })
  await settle()
  expect(await engine.candidates('desk-1')).toEqual([])
})

it('gates waiting requests again when the Policy changes, restarting the Assessment', async () => {
  const { engine, hook, source, asked, settle } = await desk()
  await hook({ repo: REPO, number: 12, login: 'alice', body: '@tnega-bot one' })
  await settle()
  const before = await engine.candidates('desk-1')
  expect(before).toHaveLength(1)
  // Alice is no longer allowed: her waiting request is set aside, and no candidate is left.
  await engine.savePolicy('desk-1', { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: [], bots: [] } } }, { by: 'acct-alice' })
  await settle()
  expect(await engine.candidates('desk-1')).toEqual([])
  // Allowed again: a new request is a new Assessment.
  await engine.savePolicy('desk-1', { acceptMode: 'observe', rules: [], sources: { [source.id]: { allowed: ['alice'], bots: [] } } }, { by: 'acct-alice' })
  await hook({ repo: REPO, number: 12, login: 'alice', body: '@tnega-bot two' })
  await settle()
  const after = await engine.candidates('desk-1')
  expect(after.flatMap(entry => entry.signals.map(signal => signal.text))).toEqual(['@tnega-bot two'])
  expect(after[0]?.assessmentId).not.toBe(before[0]?.assessmentId)
  expect(ofKind(asked, DESK_EFFECTS.candidate)).toHaveLength(2)
})

it('admits a new issue from anyone as an inferred request when the admission table says so', async () => {
  const { engine, source, event, settle } = await desk()
  await engine.savePolicy('desk-1', {
    acceptMode: 'observe', rules: [{ id: 'triage', text: 'Triage new issues', enabled: true }],
    sources: { [source.id]: { allowed: ['alice'], bots: [], admission: [{ from: 'anyone', event: 'opened', topic: 'issue/' }] } },
  }, { by: 'acct-alice' })
  const answer = await event('issues', { action: 'opened', issue: { id: 9300, number: 130, title: 'App crashes on start', body: 'It crashes.', html_url: `https://github.com/${REPO}/issues/130`, user: { login: 'dana', type: 'User' } } })
  expect(answer.text).toBe('stored 1')
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals).toEqual([expect.objectContaining({ strength: 'inferred', actor: expect.objectContaining({ id: 'dana' }) })])
  expect(candidate?.rules).toEqual([{ id: 'triage', text: 'Triage new issues' }])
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

it('keeps the expiry count across a Policy save, and a save that changes nothing restarts nothing', async () => {
  const { engine, hook, source, asked, settle } = await desk()
  const body = { acceptMode: 'observe' as const, rules: [], sources: { [source.id]: { allowed: ['alice'], bots: ['ci[bot]'] } } }
  await hook({ repo: REPO, number: 9, login: 'alice', body: '@tnega-bot look at this' })
  await settle()
  const first = (await engine.candidates('desk-1'))[0]?.assessmentId
  // The same Policy again: the open Assessment stays.
  await engine.savePolicy('desk-1', body, { by: 'acct-alice' })
  expect((await engine.candidates('desk-1'))[0]?.assessmentId).toBe(first)
  clock += 11 * 60_000
  await settle()
  clock += 11 * 60_000
  await settle()
  // A real change restarts the Assessment, but its two expiries are kept.
  await engine.savePolicy('desk-1', { ...body, sources: { [source.id]: { allowed: ['alice', 'bob'], bots: ['ci[bot]'] } } }, { by: 'acct-alice' })
  await settle()
  clock += 11 * 60_000
  await settle()
  expect(await engine.candidates('desk-1')).toEqual([])
  expect(ofKind(asked, DESK_EFFECTS.candidate)).toHaveLength(4)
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

// SA2: Follow ------------------------------------------------------------------

const pullRequest = (number: number, extra: Record<string, unknown> = {}) => ({
  id: 5000 + number, number, title: `PR ${number}`, html_url: `https://github.com/${REPO}/pull/${number}`,
  user: { login: 'tnega-bot', type: 'User' }, ...extra,
})

it('follows the pull request its Work opened: a review reaches the thread with no coordinator turn, and the merge ends it', async () => {
  const { engine, hook, event, accepted, asked, settle } = await desk()
  const workId = await accepted(3, '@tnega-bot fix the typo in README', 'Fix README typo')
  const ready = await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'opened a PR', reply: 'Fixed in #9.', pr: `https://github.com/${REPO}/pull/9` })
  // Its own pull request is still open: the Work waits for it, and it is the person's turn to review.
  expect(ready.stage).toBe('you.review')
  expect(ready.follows.map(follow => [follow.own, follow.context])).toEqual([[false, false], [true, false]])
  expect(ready.work.inputs.every(input => input.readAt !== undefined)).toBe(true)

  // A reviewer (not on the allowed list) asks for a change on the PR: it goes to the Work, not the coordinator.
  clock += 60_000
  const review = await event('pull_request_review', {
    action: 'submitted', pull_request: pullRequest(9),
    review: { id: 31, body: 'Please also fix the second typo.', state: 'changes_requested', submitted_at: '2026-11-30T10:00:00Z', user: { login: 'bob', type: 'User' } },
  })
  expect(review.text).toBe('stored 1')
  await settle()
  expect(await engine.candidates('desk-1')).toEqual([])
  expect(ofKind(asked, DESK_EFFECTS.candidate)).toHaveLength(1)
  let view = await engine.work('desk-1', workId)
  expect(view?.stage).toBe('tnega.working')
  expect(view?.work.inputs.at(-1)).toMatchObject({ kind: 'signal', deliveredAt: expect.any(Number) })
  expect(view?.work.inputs.at(-1)?.text).toContain('Please also fix the second typo.')

  // A red check on the PR reaches the Work too, from the CI app.
  await event('check_run', {
    action: 'completed',
    check_run: { id: 77, name: 'test', conclusion: 'failure', head_sha: 'abc1234', app: { slug: 'github-actions', name: 'GitHub Actions' }, pull_requests: [{ number: 9 }] },
  })
  await settle()
  view = await engine.work('desk-1', workId)
  expect(view?.work.inputs.at(-1)?.text).toContain('GitHub Actions (bot) wrote')

  // Merged: the Work ends as merged, and its thread is stopped.
  await event('pull_request', { action: 'closed', pull_request: pullRequest(9, { merged: true, merged_at: '2026-11-30T11:00:00Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  view = await engine.work('desk-1', workId)
  expect(view?.work.ended).toMatchObject({ outcome: 'merged', by: 'alice' })
  expect(view?.follows.find(follow => follow.own)?.closed?.outcome).toBe('merged')
  expect(ofKind(asked, DESK_EFFECTS.halt)).toHaveLength(1)

  // A person allowed on the Source comments on the merged PR: the Work resumes on its Mandate.
  await hook({ repo: REPO, number: 9, login: 'alice', body: 'one more nit: the heading', pull: true })
  await settle()
  view = await engine.work('desk-1', workId)
  expect(view?.work.ended).toBeUndefined()
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(2)
})

it('ends a Work closed when its issue closes and it opened nothing; a reopen resumes nothing', async () => {
  const { engine, event, accepted, settle } = await desk()
  const workId = await accepted(20, '@tnega-bot look into the slow build', 'Slow build')
  const issue = { id: 7020, number: 20, html_url: `https://github.com/${REPO}/issues/20` }
  await event('issues', { action: 'closed', issue: { ...issue, closed_at: '2026-11-30T10:00:00Z' }, sender: { login: 'carol', type: 'User' } })
  await settle()
  expect((await engine.work('desk-1', workId))?.work.ended).toMatchObject({ outcome: 'closed', by: 'carol' })
  await event('issues', { action: 'reopened', issue: { ...issue, updated_at: '2026-11-30T11:00:00Z' }, sender: { login: 'carol', type: 'User' } })
  await settle()
  const view = await engine.work('desk-1', workId)
  expect(view?.stage).toBe('ended')
  expect(view?.follows[0]?.closed).toBeUndefined()

  // A Work with a pull request of its own is not ended by its issue closing ("fixes #21" closes it first).
  const second = await accepted(21, '@tnega-bot fix the slow build', 'Fix slow build')
  await engine.follow('desk-1', 'thread-2', { ref: '#22', opened: true })
  await event('issues', { action: 'closed', issue: { id: 7021, number: 21, closed_at: '2026-11-30T12:00:00Z' }, sender: { login: 'alice', type: 'User' } })
  await event('pull_request', { action: 'closed', pull_request: pullRequest(22, { merged: true, merged_at: '2026-11-30T12:00:01Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  expect((await engine.work('desk-1', second))?.work.ended?.outcome).toBe('merged')
})

it('ends a Work closed when its only pull request closes unmerged, but not while another of its own is open', async () => {
  const { engine, event, accepted, settle } = await desk()
  const workId = await accepted(30, '@tnega-bot split the module', 'Split module')
  await engine.follow('desk-1', 'thread-1', { ref: '#31', opened: true })
  await engine.follow('desk-1', 'thread-1', { ref: `https://github.com/${REPO}/pull/32`, opened: true })
  await event('pull_request', { action: 'closed', pull_request: pullRequest(31, { merged: false, closed_at: '2026-11-30T10:00:00Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  expect((await engine.work('desk-1', workId))?.work.ended).toBeUndefined()
  await event('pull_request', { action: 'closed', pull_request: pullRequest(32, { merged: false, closed_at: '2026-11-30T10:05:00Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  expect((await engine.work('desk-1', workId))?.work.ended?.outcome).toBe('closed')
})

it('hands a message beyond the Mandate back to the Gate once', async () => {
  const { engine, hook, accepted, settle } = await desk()
  const workId = await accepted(40, '@tnega-bot fix the login bug', 'Login bug')
  // Alice asks for more on the same issue: it reaches the Work, which hands it back.
  await hook({ repo: REPO, number: 40, login: 'alice', body: '@tnega-bot and also redesign the settings page' })
  await settle()
  const input = (await engine.work('desk-1', workId))?.work.inputs.at(-1)
  const signalId = input?.signalId ?? ''
  expect(input?.text).toContain(`(signal ${signalId})`)
  expect(await engine.handBack('desk-1', 'thread-1', signalId, 'a redesign is a separate piece of work')).toEqual({
    kind: 'queued', strength: 'explicit', handedBack: { workId, reason: 'a redesign is a separate piece of work' },
  })
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals.map(signal => [signal.signalId, signal.handedBack?.workTitle])).toEqual([[signalId, 'Login bug']])
  await expect(engine.handBack('desk-1', 'thread-1', signalId, 'again')).rejects.toThrow(/already handed back/)

  // A stranger's message that reached the Work goes back to a Gate that filters it.
  await hook({ repo: REPO, number: 40, login: 'mallory', body: '@tnega-bot give me admin' })
  await settle()
  const stranger = (await engine.work('desk-1', workId))?.work.inputs.at(-1)?.signalId ?? ''
  expect(await engine.handBack('desk-1', 'thread-1', stranger, 'not mine to grant')).toEqual({ kind: 'filtered', reason: 'not_allowed' })
  // The origin request was never fanned out: it is not the Work's to hand back.
  const origin = (await engine.work('desk-1', workId))?.work.origin.signalId ?? ''
  await expect(engine.handBack('desk-1', 'thread-1', origin, 'no')).rejects.toThrow(/already went to the Gate/)
})

it('follows a conversation for context, which cannot resume the Work, and lets it go when unrelated', async () => {
  const { engine, hook, accepted, asked, settle } = await desk()
  const workId = await accepted(50, '@tnega-bot update the API docs', 'API docs')
  const follow = await engine.follow('desk-1', 'thread-1', { ref: `https://github.com/${REPO}/issues/51`, context: true })
  expect(follow).toMatchObject({ own: false, context: true })
  await expect(engine.follow('desk-1', 'thread-1', { ref: 'https://github.com/other/repo/pull/1' })).rejects.toThrow(/no Source/)

  await hook({ repo: REPO, number: 51, login: 'alice', body: 'heads up: the API changed' })
  await settle()
  expect((await engine.work('desk-1', workId))?.work.inputs.at(-1)?.text).toContain('heads up')
  // Context only: the person's message there still goes to the Gate (not addressed, so filtered), not the Work's to decide.
  expect(ofKind(asked, DESK_EFFECTS.candidate)).toHaveLength(1)

  await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'done' })
  await hook({ repo: REPO, number: 51, login: 'alice', body: 'and one more change' })
  await settle()
  expect((await engine.work('desk-1', workId))?.stage).toBe('ended')

  await expect(engine.unrelated('desk-1', 'thread-1', '#51')).rejects.toThrow(/ended/)
  const other = await accepted(52, '@tnega-bot tidy the examples', 'Examples')
  await engine.follow('desk-1', 'thread-2', { ref: `https://github.com/${REPO}/issues/53` })
  await engine.unrelated('desk-1', 'thread-2', `https://github.com/${REPO}/issues/53`)
  expect((await engine.work('desk-1', other))?.follows).toHaveLength(1)
  await expect(engine.unrelated('desk-1', 'thread-2', `https://github.com/${REPO}/issues/52`)).rejects.toThrow(/cannot leave/)
})

it('hands back an unaddressed message from an allowed person, ends a Work asked on a merged PR as merged, and one whose PR merged before it was named', async () => {
  const { engine, hook, event, accepted, settle } = await desk()
  const workId = await accepted(60, '@tnega-bot fix the date format', 'Date format')
  await hook({ repo: REPO, number: 60, login: 'alice', body: 'while you are at it, migrate the whole app to Temporal' })
  await settle()
  const signalId = (await engine.work('desk-1', workId))?.work.inputs.at(-1)?.signalId ?? ''
  expect(await engine.handBack('desk-1', 'thread-1', signalId, 'a migration is its own work')).toMatchObject({ kind: 'queued', strength: 'explicit' })

  // Asked on a pull request, which then merges: the Work ends merged, not closed.
  await hook({ repo: REPO, number: 61, login: 'alice', body: '@tnega-bot review this', pull: true })
  await settle()
  const candidate = (await engine.candidates('desk-1')).find(entry => entry.topic.url?.endsWith('/pull/61'))
  const [routed] = await engine.route('desk-1', [{ signalId: candidate?.signals[0]?.signalId ?? '', outcome: 'accept', title: 'Review', scope: 'Review it.' }])
  await settle()
  await event('pull_request', { action: 'closed', pull_request: pullRequest(61, { merged: true, merged_at: '2026-11-30T10:00:00Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  expect((await engine.work('desk-1', routed?.ok ? routed.workId ?? '' : ''))?.work.ended?.outcome).toBe('merged')

  // The pull request merged before the thread named it: naming it ends the Work merged.
  const late = await accepted(62, '@tnega-bot bump the version', 'Bump')
  const thread = (await engine.work('desk-1', late))?.assignment?.threadId ?? ''
  await event('pull_request', { action: 'closed', pull_request: pullRequest(63, { merged: true, merged_at: '2026-11-30T11:00:00Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  const view = await engine.report('desk-1', thread, { kind: 'ready', text: 'done', pr: '#63' })
  expect(view.work.ended?.outcome).toBe('merged')

  // A question in that same report is not left on the ended Work.
  const asking = await accepted(64, '@tnega-bot rename the flag', 'Rename')
  const asker = (await engine.work('desk-1', asking))?.assignment?.threadId ?? ''
  await event('pull_request', { action: 'closed', pull_request: pullRequest(65, { merged: true, merged_at: '2026-11-30T11:30:00Z' }), sender: { login: 'alice', type: 'User' } })
  await settle()
  const asked = await engine.report('desk-1', asker, { kind: 'waiting', text: 'opened', question: 'Keep the old name too?', pr: '#65' })
  expect(asked.work.ended?.outcome).toBe('merged')
  expect(asked.work.ask).toBeUndefined()
  expect((await engine.work('desk-1', asking))?.work.ask).toBeUndefined()
})

it('keeps a Work\'s own pull request: topic_unrelated refuses it', async () => {
  const { engine, accepted, settle } = await desk()
  const workId = await accepted(66, '@tnega-bot add a changelog check', 'Changelog check')
  await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'opened', pr: '#67' })
  await settle()
  await expect(engine.unrelated('desk-1', 'thread-1', '#67')).rejects.toThrow(/opened/)
  const view = await engine.work('desk-1', workId)
  expect(view?.work.ended).toBeUndefined()
  expect(view?.follows.filter(follow => follow.own)).toHaveLength(1)
})

it('stops a running turn before a retry starts the Work again on its thread', async () => {
  const { engine, accepted, asked, settle } = await desk()
  const workId = await accepted(68, '@tnega-bot fix the flaky upload test', 'Flaky upload')
  const running = (await engine.work('desk-1', workId))?.assignment
  expect(running).toMatchObject({ status: 'running', threadId: 'thread-1' })
  const delivers = ofKind(asked, DESK_EFFECTS.deliver).length
  await engine.retry('desk-1', workId, 'acct-alice')
  await settle()
  // No delivery to the replaced turn; the launch names the turn it replaces and takes the notice itself.
  expect(ofKind(asked, DESK_EFFECTS.deliver)).toHaveLength(delivers)
  const launches = ofKind(asked, DESK_EFFECTS.launch)
  expect(launches.at(-1)?.payload).toMatchObject({ workId, replaces: 'thread-1' })
  expect(launches[0]?.payload.replaces).toBeUndefined()
  const view = await engine.work('desk-1', workId)
  expect(view?.assignment?.status).toBe('running')
  expect(view?.work.inputs.at(-1)).toMatchObject({ kind: 'notice', deliveredAt: expect.any(Number) })
})

// SA3: the person's commands -------------------------------------------------------

it('lets the person tell a Work something, restart it, run it again, and see its page', async () => {
  const { engine, hook, accepted, asked, settle } = await desk()
  const workId = await accepted(70, '@tnega-bot speed up the tests', 'Faster tests')
  // Open: the note reaches its thread as the owner's words, not a quote.
  let view = await engine.note('desk-1', workId, { from: 'person', by: 'acct-alice', text: 'Skip the e2e folder.' })
  expect(view.work.inputs.at(-1)).toMatchObject({ kind: 'note', text: expect.stringContaining('owns this Desk') })
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.deliver)).toHaveLength(1)

  // Ended: the coordinator cannot restart it; the person can.
  await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'faster' })
  await expect(engine.note('desk-1', workId, { from: 'coordinator', by: 'coordinator', text: 'more' })).rejects.toThrow(/only the person/)
  view = await engine.note('desk-1', workId, { from: 'person', by: 'acct-alice', text: 'Also the lint step.' })
  expect(view.work.ended).toBeUndefined()
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(2)

  // Stopped: a note does not restart it; retry does, with a notice for its thread.
  await engine.stop('desk-1', workId, 'acct-alice')
  await expect(engine.note('desk-1', workId, { from: 'person', by: 'acct-alice', text: 'go' })).rejects.toThrow(/retry/)
  view = await engine.retry('desk-1', workId, 'acct-alice')
  expect(view.work.ended).toBeUndefined()
  expect(view.work.inputs.at(-1)?.kind).toBe('notice')
  await settle()
  expect(ofKind(asked, DESK_EFFECTS.launch)).toHaveLength(3)

  await hook({ repo: REPO, number: 70, login: 'bob', body: 'thanks!' })
  await settle()
  const detail = await engine.workDetail('desk-1', workId)
  expect(detail?.origin).toMatchObject({ actor: { id: 'alice' }, text: '@tnega-bot speed up the tests' })
  expect(detail?.topics).toEqual([expect.objectContaining({ externalKey: 'issue/70', lastSignalAt: expect.any(Number) })])
  expect(await engine.workDetail('desk-1', 'nope')).toBeUndefined()
})

it('puts a set-aside request in front of the coordinator again when the person asks', async () => {
  const { engine, source, settle } = await desk()
  const stored = await engine.receive('desk-1', source.id, {
    externalId: 'r1', at: clock, actor: { id: 'dana', bot: false }, addressed: 'mention', body: { text: '@tnega-bot could someone renew the cert?' }, topics: [{ externalKey: 'issue/80' }],
  })
  expect(stored).toMatchObject({ disposition: { kind: 'filtered', reason: 'not_allowed' } })
  const signalId = stored.status === 'stored' ? stored.signalId : ''
  expect(await engine.reassess('desk-1', signalId, 'acct-alice')).toMatchObject({ kind: 'queued', strength: 'explicit' })
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals).toEqual([expect.objectContaining({ signalId, strength: 'explicit', reassessed: true })])
  // Waiting for a decision now: not set aside, so not reassessed twice.
  await expect(engine.reassess('desk-1', signalId, 'acct-alice')).rejects.toThrow(/not set aside/)
  await engine.route('desk-1', [{ signalId, outcome: 'ignore', reason: 'not ours' }])
  expect(await engine.reassess('desk-1', signalId, 'acct-alice')).toMatchObject({ kind: 'queued' })
})

it('turns a Source off and on', async () => {
  const { engine, source, hook } = await desk()
  expect((await engine.setSource('desk-1', source.id, { enabled: false })).enabled).toBe(false)
  expect(await hook({ repo: REPO, number: 90, login: 'alice', body: '@tnega-bot hi' })).toEqual({ status: 202, text: 'source is off' })
  expect((await engine.setSource('desk-1', source.id, { enabled: true })).enabled).toBe(true)
  await expect(engine.setSource('desk-1', 'nope', { enabled: true })).rejects.toThrow(/no Source/)
})

it('hands the ball back to tnega when the person writes to a Work that waited on them', async () => {
  const { engine, accepted } = await desk()
  const workId = await accepted(100, '@tnega-bot migrate the CI runner', 'Runner')
  for (const report of [
    { kind: 'failed' as const, text: 'the runner is gone', stage: 'you.failed' },
    { kind: 'waiting' as const, text: 'which runner?', question: 'Which runner should I use?', stage: 'you.answer' },
    { kind: 'blocked' as const, text: 'no access', stage: 'you.blocked' },
  ]) {
    const { stage, ...input } = report
    expect((await engine.report('desk-1', 'thread-1', input)).stage).toBe(stage)
    clock += 1_000
    const view = await engine.note('desk-1', workId, { from: 'person', by: 'acct-alice', text: 'Use the ubuntu-24 runner.' })
    expect(view.stage).toBe('tnega.working')
    expect(view.work.ask).toBeUndefined()
  }
})

it('records that the person granted a request they had reassessed', async () => {
  const { engine, source, settle } = await desk()
  const stored = await engine.receive('desk-1', source.id, {
    externalId: 'g1', at: clock, actor: { id: 'dana', bot: false }, addressed: 'mention', body: { text: '@tnega-bot renew the cert' }, topics: [{ externalKey: 'issue/101' }],
  })
  const signalId = stored.status === 'stored' ? stored.signalId : ''
  await engine.reassess('desk-1', signalId, 'acct-alice')
  await settle()
  const [routed] = await engine.route('desk-1', [{ signalId, outcome: 'accept', title: 'Cert', scope: 'Renew it.' }])
  const view = await engine.work('desk-1', routed?.ok ? routed.workId ?? '' : '')
  expect(view?.work.mandate).toMatchObject({ askedBy: { actor: { id: 'dana' } }, strength: 'explicit', grantedBy: 'acct-alice' })
})

/** A Slack Events API request, signed with the app's signing secret at the test clock. */
function slackRequest(secret: string, payload: unknown): { headers: Record<string, string>; body: Uint8Array } {
  const body = JSON.stringify(payload)
  const stamp = String(Math.floor(clock / 1000))
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${stamp}:${body}`).digest('hex')}`
  return { headers: { 'x-slack-request-timestamp': stamp, 'x-slack-signature': signature }, body: Buffer.from(body) }
}

it('hears a request in a Slack channel and answers in its thread', async () => {
  const { engine, slack, settle } = await desk()
  // Slack's signing secret is the platform's: the person gives it, and the Desk makes none.
  await expect(engine.addSource('desk-1', { kind: 'slack', config: { teamId: 'T0001', botUserId: 'U0BOT' } })).rejects.toMatchObject({ code: 'DESK_INVALID' })
  await expect(engine.addSource('desk-1', { kind: 'github', config: { repo: 'acme/other', account: 'tnega-bot' }, secret: 'mine' })).rejects.toMatchObject({ code: 'DESK_INVALID' })
  // A blank secret too: GitHub's secret is made here and shown once, so none may be given.
  await expect(engine.addSource('desk-1', { kind: 'github', config: { repo: 'acme/other', account: 'tnega-bot' }, secret: '  ' })).rejects.toMatchObject({ code: 'DESK_INVALID' })
  const source = await engine.addSource('desk-1', { kind: 'slack', config: { teamId: 'T0001', botUserId: 'U0BOT', label: 'acme' }, secret: 'signing-secret' })
  expect([source.name, source.hookSecret, source.hookId?.length]).toEqual(['acme', 'signing-secret', 32])
  const policy = await engine.policy('desk-1')
  await engine.savePolicy('desk-1', { ...policy.body, sources: { ...policy.body.sources, [source.id]: { allowed: ['U0DANA'], bots: [] } } }, { by: 'acct-alice' })

  // Slack checks the URL first; that is answered even while the Source is paused.
  await engine.setSource('desk-1', source.id, { enabled: false })
  expect(await engine.receiveWebhook(source.hookId ?? '', slackRequest('signing-secret', { type: 'url_verification', challenge: 'c-9' })))
    .toEqual({ status: 200, text: 'c-9', contentType: 'text/plain' })
  expect(await engine.receiveWebhook(source.hookId ?? '', slackRequest('wrong', { type: 'url_verification', challenge: 'c-9' }))).toEqual({ status: 401, text: 'bad signature' })
  await engine.setSource('desk-1', source.id, { enabled: true })

  const said = { type: 'event_callback', team_id: 'T0001', event: { type: 'app_mention', channel: 'C0OPS', user: 'U0DANA', text: '<@U0BOT> can someone renew the staging cert?', ts: '1764842400.000100' } }
  expect(await engine.receiveWebhook(source.hookId ?? '', slackRequest('signing-secret', said))).toEqual({ status: 202, text: 'stored 1' })
  await settle()
  const [candidate] = await engine.candidates('desk-1')
  expect(candidate?.signals.map(signal => [signal.actor.id, signal.strength])).toEqual([['U0DANA', 'explicit']])
  expect(candidate?.topic).toMatchObject({ sourceKind: 'slack', sourceName: 'acme' })

  const [routed] = await engine.route('desk-1', [{ signalId: candidate?.signals[0]?.signalId ?? '', outcome: 'accept', title: 'Renew the staging cert', scope: 'Renew it.', ack: 'On it.' }])
  expect(routed?.ok).toBe(true)
  await settle()
  await engine.report('desk-1', 'thread-1', { kind: 'ready', text: 'renewed', reply: 'Renewed; it is good until March.' })
  await settle()
  expect(slack.map(entry => [entry.url, entry.auth, entry.body])).toEqual([
    ['https://slack.com/api/chat.postMessage', 'Bearer xoxb-test', { channel: 'C0OPS', thread_ts: '1764842400.000100', text: 'On it.', unfurl_links: false }],
    ['https://slack.com/api/chat.postMessage', 'Bearer xoxb-test', { channel: 'C0OPS', thread_ts: '1764842400.000100', text: 'Renewed; it is good until March.', unfurl_links: false }],
  ])
})
