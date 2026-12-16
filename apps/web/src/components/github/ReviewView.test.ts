// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { diffRows, pullsApi, type DraftReview, type PullDetail } from '../../lib/pulls-api'
import { ReviewView } from './ReviewView'

beforeEach(() => localStorage.clear())
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const URL_140 = 'https://github.com/acme/gw/pull/140'
const detail: PullDetail = {
  url: URL_140, repo: 'acme/gw', number: 140, title: 'Retry with backoff', summary: '', author: 'sam', state: 'open',
  head: 'sam/retry', base: 'main', files: 1, additions: 3, deletions: 1, mine: false, checks: [], threads: [], reviews: [],
  requested: ['me'], readiness: { ready: false, reasons: ['Needs approval'] }, autoMerge: false,
}
const draft: DraftReview = { url: URL_140, summary: 'Sound change, one risk.', notes: [
  { path: 'src/retry.ts', line: 13, body: 'Add jitter.' },
  { path: 'src/retry.ts', line: 14, body: 'Nit: name the 5.' },
] }
const patch = '@@ -12,3 +12,4 @@ fn\n a\n-b\n+c\n+d\n e'

it('numbers diff rows on both sides', () => {
  expect(diffRows(patch)).toEqual([
    { kind: 'hunk', text: 'fn' },
    { kind: 'ctx', text: 'a', old: 12, new: 12 },
    { kind: 'del', text: 'b', old: 13 },
    { kind: 'add', text: 'c', new: 13 },
    { kind: 'add', text: 'd', new: 14 },
    { kind: 'ctx', text: 'e', old: 14, new: 15 },
  ])
})

it('shows tnega’s drafts beside the diff and posts only what the person kept and wrote', async () => {
  vi.spyOn(pullsApi, 'files').mockResolvedValue({ files: [{ path: 'src/retry.ts', status: 'modified', additions: 3, deletions: 1, patch }] })
  const review = vi.spyOn(pullsApi, 'review').mockResolvedValue({ ok: true })
  const view = render(createElement(ReviewView, { workspace: '/w', detail, draft }))
  expect(await view.findByText('Add jitter.')).toBeTruthy()
  expect(view.getByText('Sound change, one risk.')).toBeTruthy()
  expect(view.getAllByText(/draft, not posted/)).toHaveLength(2)
  expect(view.getByRole('button', { name: 'Submit review' }).hasAttribute('disabled')).toBe(true)

  fireEvent.click(view.getAllByRole('button', { name: 'Keep' })[0]!)
  fireEvent.click(view.getAllByRole('button', { name: 'Drop' })[1]!)
  expect(view.queryByText('Nit: name the 5.')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'Comment on line 15' }))
  fireEvent.change(view.getByRole('textbox', { name: 'Comment on line 15' }), { target: { value: 'Why e?' } })
  fireEvent.click(view.getByRole('button', { name: 'Add comment' }))
  expect(view.getByText(/2 comments \(1 from tnega, kept\)/)).toBeTruthy()
  fireEvent.click(view.getByRole('radio', { name: 'Request changes' }))
  fireEvent.click(view.getByRole('checkbox', { name: 'Viewed src/retry.ts' }))
  expect(view.getByText('1 of 1 viewed')).toBeTruthy()

  fireEvent.click(view.getByRole('button', { name: 'Submit review' }))
  await waitFor(() => expect(review).toHaveBeenCalledWith('/w', URL_140, {
    verdict: 'request-changes',
    body: '',
    comments: [{ path: 'src/retry.ts', line: 13, body: 'Add jitter.' }, { path: 'src/retry.ts', line: 15, body: 'Why e?' }],
  }))
  expect(await view.findByText(/submitted/)).toBeTruthy()
  expect(localStorage.getItem(`tnega.review.${URL_140}`)).toBeNull()
})

it('preserves pending comments when cancelling an edit and requires comments for Request changes', async () => {
  vi.spyOn(pullsApi, 'files').mockResolvedValue({ files: [{ path: 'src/retry.ts', status: 'modified', additions: 3, deletions: 1, patch }] })
  const view = render(createElement(ReviewView, { workspace: '/w', detail, draft: undefined }))
  fireEvent.click(await view.findByRole('button', { name: 'Comment on line 15' }))
  fireEvent.change(view.getByRole('textbox', { name: 'Comment on line 15' }), { target: { value: 'Keep me' } })
  fireEvent.click(view.getByRole('button', { name: 'Add comment' }))
  fireEvent.click(view.getByRole('button', { name: 'Edit' }))
  fireEvent.change(view.getByRole('textbox', { name: 'Comment on line 15' }), { target: { value: 'Discarded edit' } })
  fireEvent.click(view.getByRole('button', { name: 'Cancel' }))
  expect(view.getByText('Keep me')).toBeTruthy()

  fireEvent.click(view.getByRole('button', { name: 'Delete' }))
  fireEvent.click(view.getByRole('radio', { name: 'Request changes' }))
  expect(view.getByRole('button', { name: 'Submit review' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(view.getByRole('radio', { name: 'Approve' }))
  expect(view.getByRole('button', { name: 'Submit review' }).hasAttribute('disabled')).toBe(false)
})

it('keeps the person’s choices across a reload of the panel', async () => {
  vi.spyOn(pullsApi, 'files').mockResolvedValue({ files: [{ path: 'src/retry.ts', status: 'modified', additions: 3, deletions: 1, patch }] })
  const first = render(createElement(ReviewView, { workspace: '/w', detail, draft }))
  fireEvent.click((await first.findAllByRole('button', { name: 'Drop' }))[0]!)
  first.unmount()
  const second = render(createElement(ReviewView, { workspace: '/w', detail, draft }))
  await second.findByText('Nit: name the 5.')
  expect(second.queryByText('Add jitter.')).toBeNull()
})
