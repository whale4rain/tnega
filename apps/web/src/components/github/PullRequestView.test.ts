// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { COMPOSER_INSERT } from '../../lib/browser-live'
import { pullsApi, type PullDetail, type PullListItem } from '../../lib/pulls-api'
import { PullRequestCard } from './PullRequestCard'
import { PullRequestList } from './PullRequestList'
import { PullRequestView } from './PullRequestView'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const URL_131 = 'https://github.com/acme/app/pull/131'

const detail: PullDetail = {
  url: URL_131, repo: 'acme/app', number: 131, title: 'Keep the click gesture', summary: 'Keeps the click.', author: 'me', state: 'open',
  head: 'claude/safari', base: 'main', files: 2, additions: 64, deletions: 9, mine: true,
  checks: [
    { name: 'typecheck', status: 'passed', seconds: 42 },
    { name: 'e2e (webkit)', status: 'failed', seconds: 180, summary: 'export works in Safari', url: 'https://ci/1' },
  ],
  threads: [
    { id: 'T1', path: 'download.ts', line: 43, resolved: false, comments: [{ id: 9, author: 'dana', body: 'Use a finally?', at: '' }] },
    { id: 'T2', resolved: true, comments: [] },
  ],
  reviews: [{ author: 'dana', state: 'changes', at: '' }],
  requested: [],
  readiness: { ready: false, reasons: ['1 check failing', 'Changes requested'] },
  autoMerge: false,
}

function inserts(): string[] {
  const texts: string[] = []
  const listener = (event: Event) => { if (event instanceof CustomEvent) texts.push(String(event.detail?.text ?? '')) }
  window.addEventListener(COMPOSER_INSERT, listener)
  return texts
}

it('shows checks, the open comment and why it cannot merge, with merge held back', async () => {
  vi.spyOn(pullsApi, 'view').mockResolvedValue(detail)
  const view = render(createElement(PullRequestView, { workspace: '/w', url: URL_131, visible: true }))
  expect(await view.findByText('Keep the click gesture')).toBeTruthy()
  expect(view.getByText('Checks · 1 of 2 passed')).toBeTruthy()
  expect(view.getByText('Review · 1 open comment')).toBeTruthy()
  expect(view.getByText('dana requested changes · 1 resolved comment hidden')).toBeTruthy()
  expect(view.getByText('Not ready to merge')).toBeTruthy()
  expect(view.getByText('1 check failing · Changes requested')).toBeTruthy()
  expect(view.getByRole('button', { name: 'Squash and merge' }).hasAttribute('disabled')).toBe(true)
})

it('asks tnega through the composer and merges only on a press', async () => {
  vi.spyOn(pullsApi, 'view').mockResolvedValue(detail)
  const auto = vi.spyOn(pullsApi, 'mergeWhenReady').mockResolvedValue({ ok: true })
  const resolve = vi.spyOn(pullsApi, 'resolve').mockResolvedValue({ ok: true })
  const texts = inserts()
  const view = render(createElement(PullRequestView, { workspace: '/w', url: URL_131, visible: true }))
  fireEvent.click(await view.findByRole('button', { name: 'Ask tnega to fix e2e (webkit)' }))
  expect(texts.at(-1)).toContain('“e2e (webkit)” fails')
  fireEvent.click(view.getByRole('button', { name: 'Ask tnega to address' }))
  expect(texts.at(-1)).toContain('download.ts:43')
  fireEvent.click(view.getByRole('button', { name: 'Resolve' }))
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('/w', URL_131, 'T1'))
  fireEvent.click(view.getByRole('button', { name: 'Merge when ready' }))
  await waitFor(() => expect(auto).toHaveBeenCalledWith('/w', URL_131, true))
  expect(texts.at(-1)).toContain('ready to merge')
})

it('puts one card in the chat that opens the tab and shows a dot when it needs you', async () => {
  vi.spyOn(pullsApi, 'view').mockResolvedValue(detail)
  const onOpen = vi.fn()
  const view = render(createElement(PullRequestCard, { workspace: '/w', url: URL_131, onOpen }))
  const card = await view.findByRole('button', { name: 'Open pull request: PR #131 · Keep the click gesture, needs you' })
  expect(within(card).getByText('1 of 2 checks · 1 review comment')).toBeTruthy()
  fireEvent.click(card)
  expect(onOpen).toHaveBeenCalled()
})

const item = (over: Partial<PullListItem>): PullListItem => ({
  url: URL_131, repo: 'acme/app', number: 131, title: 'Safari fix', author: 'me', state: 'open', relation: 'mine', updatedAt: '',
  checks: { failed: 0, running: 0, total: 2 }, approved: false, autoMerge: false, readiness: { ready: false, reasons: [] }, ...over,
})

it('lists pull requests on Home, those that need you first, with one action each', async () => {
  vi.spyOn(pullsApi, 'list').mockResolvedValue({ pulls: [
    item({ title: 'Safari fix', checks: { failed: 1, running: 0, total: 2 } }),
    item({ url: 'https://github.com/acme/gw/pull/140', number: 140, title: 'Retry', relation: 'review', author: 'sam' }),
    item({ url: 'https://github.com/acme/app/pull/129', number: 129, title: 'Shutdown', approved: true, readiness: { ready: true, reasons: [] } }),
    item({ url: 'https://github.com/acme/app/pull/135', number: 135, title: 'Board' }),
  ] })
  const merge = vi.spyOn(pullsApi, 'merge').mockResolvedValue({ ok: true })
  const view = render(createElement(PullRequestList, { workspace: '/w' }))
  expect(await view.findByText('Pull requests · 4')).toBeTruthy()
  expect(view.getByRole('radio', { name: 'Needs you · 3' }).getAttribute('aria-checked')).toBe('true')
  expect(view.queryByText('Board')).toBeNull()
  expect(view.getByRole('button', { name: 'Ask tnega to fix Safari fix' })).toBeTruthy()
  expect(view.getByRole('link', { name: 'Review Retry' }).getAttribute('href')).toBe('https://github.com/acme/gw/pull/140/files')
  fireEvent.click(view.getByRole('button', { name: 'Merge Shutdown' }))
  await waitFor(() => expect(merge).toHaveBeenCalledWith('/w', 'https://github.com/acme/app/pull/129'))
  fireEvent.click(view.getByRole('radio', { name: 'All' }))
  expect(view.getByText('Board')).toBeTruthy()
})

it('shows nothing on Home without a GitHub key', async () => {
  const list = vi.spyOn(pullsApi, 'list').mockRejectedValue(new Error('No GitHub key'))
  const view = render(createElement(PullRequestList, { workspace: '/w' }))
  await waitFor(() => expect(list).toHaveBeenCalled())
  expect(view.container.innerHTML).toBe('')
})
