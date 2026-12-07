// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DeskForecast, DeskSnapshot, DeskWorkDetail, DeskWorkView } from '@tnega/client/desk'
import { api } from '../../lib/api'
import { HostContext, type Host } from '../../lib/host'
import { projectApi } from '../../lib/project-api'
import { DeskApp } from './DeskApp'
import type { DeskRoute } from './model'

const HOST: Host = { server: true, features: { signIn: true, desk: true } }

const snapshot: DeskSnapshot = {
  desk: { id: 'desk-1', workspace: '/srv/members/mia', owner: 'acct-mia', createdAt: 1 },
  sources: [{ id: 'src-1', kind: 'github', name: 'acme/app', config: { repo: 'acme/app', account: 'tnega-bot' }, enabled: true, createdAt: 1, hookPath: '/hooks/abc' }],
  policy: { version: 4, hash: 'h', savedBy: 'acct-mia', savedAt: 1, body: { acceptMode: 'observe', rules: [{ id: 'flaky', text: 'Fix flaky tests', enabled: true }], sources: { 'src-1': { allowed: ['alice'], bots: [] } } } },
}

const asking: DeskWorkView = {
  stage: 'you.answer', group: 'you',
  follows: [{ topicId: 't1', workId: 'w1', own: false, context: false }],
  topics: [{ id: 't1', sourceId: 'src-1', externalKey: 'issue/212' }],
  work: {
    id: 'w1', title: 'Bump Playwright to 1.58', createdAt: Date.now() - 60_000, inputs: [],
    mandate: { askedBy: { sourceId: 'src-1', actor: { id: 'alice', bot: false } }, topicId: 't1', strength: 'explicit', scope: 'Bump it and fix what breaks.', rules: [], policyVersion: 4 },
    origin: { signalId: 'sig-1', topicId: 't1' },
    ask: { question: 'Hold the bump, or pin the two tests?', at: Date.now() - 60_000 },
  },
}

const forecast: DeskForecast = {
  forecasts: [{ decision: { id: 'dec-1', topicId: 't2', outcome: 'forecast', signalIds: ['s2'], reason: 'r', policyVersion: 4, at: Date.now(), judgements: [{ ruleId: 'flaky', applies: true, why: 'red' }], would: { title: 'Fix the flaky upload test', scope: 'x' } } }],
  summary: { since: 0, total: 1, reviewed: 0, right: 0, rules: [{ ruleId: 'flaky', text: 'Fix flaky tests', forecasts: 1, right: 0, wrong: 0 }] },
}

beforeEach(() => {
  vi.spyOn(api, 'desk').mockResolvedValue(snapshot)
  vi.spyOn(api, 'deskWorks').mockResolvedValue({ works: [asking] })
  vi.spyOn(api, 'deskForecast').mockResolvedValue(forecast)
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const show = (route: DeskRoute, host: Host = HOST) => render(createElement(HostContext.Provider, { value: host }, createElement(DeskApp, { route })))

it('shows what needs you on Today, and sends a request to the Desk', async () => {
  const send = vi.spyOn(projectApi, 'send').mockResolvedValue({ messageId: 'm1', createdAt: 1 })
  show({ page: 'today' })
  expect(await screen.findAllByRole('link', { name: 'Bump Playwright to 1.58' })).toHaveLength(2)
  expect(screen.getByText('Hold the bump, or pin the two tests?')).toBeTruthy()
  expect(screen.getByText('alice asked on issue #212')).toBeTruthy()
  expect(screen.getByText('One thing waits for you.')).toBeTruthy()
  expect(await screen.findByText(/1 thing it would have taken on waits/)).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: 'Ask tnega' }), { target: { value: 'Upgrade the docs build to Node 24' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(send).toHaveBeenCalledWith('/srv/members/mia', 'desk-1', 'Upgrade the docs build to Node 24'))
  expect(await screen.findByText(/Sent to your Desk/)).toBeTruthy()
})

it('answers a Work\'s question from its page', async () => {
  const detail: DeskWorkDetail = { ...asking, topics: asking.topics ?? [], origin: { actor: { id: 'alice', bot: false }, text: '@tnega-bot bump Playwright', at: 1 } }
  vi.spyOn(api, 'deskWork').mockResolvedValue({ work: detail })
  const tell = vi.spyOn(api, 'deskTellWork').mockResolvedValue({ work: asking })
  show({ page: 'work', workId: 'w1' })
  expect(await screen.findByRole('heading', { name: 'Bump Playwright to 1.58' })).toBeTruthy()
  expect(screen.getByText('@tnega-bot bump Playwright')).toBeTruthy()
  expect(screen.getByText('Explicit request, no rule needed · rules version 4')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'Pin them.' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  await waitFor(() => expect(tell).toHaveBeenCalledWith('w1', 'Pin them.'))
})

it('marks a forecast right, and changes whether rules may act', async () => {
  const review = vi.spyOn(api, 'deskReviewForecast').mockResolvedValue({ decision: forecast.forecasts[0]!.decision })
  const save = vi.spyOn(api, 'deskSavePolicy').mockResolvedValue({ policy: { ...snapshot.policy, version: 5 } })
  show({ page: 'forecast' })
  fireEvent.click(await screen.findByRole('button', { name: 'Right call: Fix the flaky upload test' }))
  await waitFor(() => expect(review).toHaveBeenCalledWith('dec-1', true))
  expect(screen.getByRole('radio', { name: 'Watch' }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(screen.getByRole('radio', { name: 'Act' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({ ...snapshot.policy.body, acceptMode: 'act' }, 4))
})

it('saves who may ask as a new version of the rules', async () => {
  const save = vi.spyOn(api, 'deskSavePolicy').mockResolvedValue({ policy: { ...snapshot.policy, version: 5 } })
  show({ page: 'rules' })
  const allowed = await screen.findByLabelText('People who may ask (logins)')
  fireEvent.change(allowed, { target: { value: 'alice, @bob' } })
  expect(screen.getByText(/1 change\. Saving makes version 5/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Save as version 5' }))
  await waitFor(() => expect(save).toHaveBeenCalledWith({
    acceptMode: 'observe', rules: [{ id: 'flaky', text: 'Fix flaky tests', enabled: true }], sources: { 'src-1': { allowed: ['alice', 'bob'], bots: [] } },
  }, 4))
})

it('says so on a host without a Desk, and never asks for one', () => {
  show({ page: 'today' }, { server: false, features: {} })
  expect(screen.getByRole('heading', { name: 'The Desk is not on here' })).toBeTruthy()
  expect(api.desk).not.toHaveBeenCalled()
})

it('adds a Slack Source with its signing secret, and says how to point Slack at it', async () => {
  vi.spyOn(api, 'desk').mockResolvedValue({ ...snapshot, kinds: [{ kind: 'github', title: 'GitHub', hookSecret: 'generated' }, { kind: 'slack', title: 'Slack', hookSecret: 'given' }] })
  const add = vi.spyOn(api, 'deskAddSource').mockResolvedValue({ source: { id: 'src-2', kind: 'slack', name: 'acme', config: { teamId: 'T0001', botUserId: 'U0BOT', label: 'acme' }, enabled: true, createdAt: 2, hookPath: '/hooks/def' } })
  show({ page: 'sources' })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a source' }))
  fireEvent.click(screen.getByRole('radio', { name: 'Slack' }))
  fireEvent.change(screen.getByLabelText('Workspace id'), { target: { value: 'T0001' } })
  fireEvent.change(screen.getByLabelText("The app's bot user id"), { target: { value: 'U0BOT' } })
  fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'acme' } })
  fireEvent.change(screen.getByLabelText('Signing secret'), { target: { value: ' s3cret ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  await waitFor(() => expect(add).toHaveBeenCalledWith('slack', { teamId: 'T0001', botUserId: 'U0BOT', label: 'acme' }, 's3cret'))
  expect(await screen.findByText(/Set it as the Request URL under Event Subscriptions/)).toBeTruthy()
  expect(screen.queryByText(/It is shown once/)).toBeNull()
})

it('offers GitHub alone when the server does not list its kinds', async () => {
  const add = vi.spyOn(api, 'deskAddSource').mockResolvedValue({ source: { id: 'src-3', kind: 'github', name: 'acme/web', config: {}, enabled: true, createdAt: 3, hookPath: '/hooks/ghi' }, hookSecret: 'made-here' })
  show({ page: 'sources' })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a source' }))
  expect(screen.queryByRole('radiogroup', { name: 'Kind of source' })).toBeNull()
  fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'acme/web' } })
  fireEvent.change(screen.getByLabelText("tnega's GitHub account"), { target: { value: '@tnega-bot' } })
  fireEvent.click(screen.getByRole('button', { name: 'Add' }))
  await waitFor(() => expect(add).toHaveBeenCalledWith('github', { repo: 'acme/web', account: 'tnega-bot' }, undefined))
  expect(await screen.findByText('made-here')).toBeTruthy()
})

it('gives every add-source field a pattern the browser can compile', async () => {
  vi.spyOn(api, 'desk').mockResolvedValue({ ...snapshot, kinds: [{ kind: 'github', title: 'GitHub', hookSecret: 'generated' }, { kind: 'slack', title: 'Slack', hookSecret: 'given' }] })
  show({ page: 'sources' })
  fireEvent.click(await screen.findByRole('button', { name: 'Add a source' }))
  for (const kind of ['GitHub', 'Slack']) {
    fireEvent.click(screen.getByRole('radio', { name: kind }))
    // Browsers compile `pattern` with the `v` flag, where an unescaped `-` in a class is an error.
    for (const input of document.querySelectorAll('input[pattern]')) {
      expect(() => new RegExp(`^(?:${input.getAttribute('pattern') ?? ''})$`, 'v')).not.toThrow()
    }
  }
})
