import { expect, it } from 'vitest'
import { createDraftReviewTool, parseDraftReview } from '../src/index.js'

const url = 'https://github.com/acme/gw/pull/140'

it('accepts a summary and line notes for a pull request and posts nothing', async () => {
  const tool = createDraftReviewTool()
  const notes = [{ path: 'src/retry.ts', line: 13, body: 'Add jitter.' }]
  expect(parseDraftReview({ url: `${url}/`, summary: 'Sound change.', notes })).toEqual({ url, summary: 'Sound change.', notes })
  expect(await tool.execute({ url, summary: 'Sound change.', notes }, {})).toMatchObject({ drafted: 1, posted: false })
})

it('says what is wrong with a bad draft', () => {
  expect(() => parseDraftReview({ url: 'https://github.com/acme/gw/issues/3', summary: 'x', notes: [] })).toThrow(/pull request link/)
  expect(() => parseDraftReview({ url, summary: '', notes: [] })).toThrow(/summary/)
  expect(() => parseDraftReview({ url, summary: 'x', notes: [{ path: 'a.ts', line: 0, body: 'b' }] })).toThrow(/line/)
  expect(() => parseDraftReview({ url, summary: 'x', notes: [{ path: 'a.ts', line: 2, body: ' ' }] })).toThrow(/body/)
})
