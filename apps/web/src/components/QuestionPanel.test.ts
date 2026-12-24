// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import type { PendingQuestionRequest } from '../lib/types'
import { QuestionCard, QuestionPanel } from './QuestionPanel'

afterEach(() => { cleanup(); vi.restoreAllMocks() })
const request: PendingQuestionRequest = {
  requestId: 'request', agentId: 'agent', mode: 'blocking', createdAt: 1, status: 'pending',
  questions: [
    { id: 'direction', question: 'Pick a direction', options: [{ label: 'A', description: 'First option' }, { label: 'B' }] },
    { id: 'extra', question: '', optional: true },
  ],
}

it('requires an explicit answer, keeps free text for every question, and permits skipping optional questions', async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined)
  const view = render(createElement(QuestionCard, { request, onAnswer }))
  const submit = view.getByRole('button', { name: 'Submit answer' })
  expect(submit.hasAttribute('disabled')).toBe(true)
  expect(view.getAllByRole('textbox')).toHaveLength(2)
  expect(view.getByText('Your input')).toBeTruthy()
  fireEvent.click(view.getByRole('radio', { name: 'A First option' }))
  fireEvent.change(view.getByRole('textbox', { name: 'Pick a direction: additional or custom answer' }), { target: { value: '  prefer this one  ' } })
  fireEvent.click(submit)
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith([{ questionId: 'direction', selected: ['A'], text: 'prefer this one' }]))
})

it('blocks duplicate submissions and shows server errors without losing the draft', async () => {
  let reject: ((error: Error) => void) | undefined
  const onAnswer = vi.fn(() => new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise }))
  const view = render(createElement(QuestionCard, { request, onAnswer }))
  fireEvent.change(view.getByRole('textbox', { name: 'Pick a direction: additional or custom answer' }), { target: { value: 'My own plan' } })
  fireEvent.click(view.getByRole('button', { name: 'Submit answer' }))
  fireEvent.submit(view.getByRole('form', { name: 'Session question' }))
  expect(onAnswer).toHaveBeenCalledTimes(1)
  reject?.(new Error('Invalid answer format'))
  expect(await view.findByRole('alert')).toHaveProperty('textContent', 'Invalid answer format')
  expect(view.getByRole('textbox', { name: 'Pick a direction: additional or custom answer' })).toHaveProperty('value', 'My own plan')
})

it('allows explicitly skipping a request whose questions are all optional', async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined)
  const view = render(createElement(QuestionCard, { request: { ...request, questions: [{ id: 'optional', optional: true, options: [{ label: 'A' }] }] }, onAnswer }))
  expect(view.getByRole('radio', { name: 'A' })).toHaveProperty('checked', false)
  fireEvent.click(view.getByRole('button', { name: 'Skip question' }))
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith([]))
})

it('accepts multiple options and never treats whitespace as a meaningful response', async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined)
  const view = render(createElement(QuestionCard, { request: { ...request, mode: 'nonblocking', questions: [{ id: 'choices', multiple: true, options: [{ label: 'A' }, { label: 'B' }] }] }, onAnswer }))
  fireEvent.change(view.getByRole('textbox'), { target: { value: '  ' } })
  expect(view.getByRole('button', { name: 'Submit answer' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(view.getByRole('checkbox', { name: 'A' }))
  fireEvent.click(view.getByRole('checkbox', { name: 'B' }))
  fireEvent.click(view.getByRole('button', { name: 'Submit answer' }))
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith([{ questionId: 'choices', text: '', selected: ['A', 'B'] }]))
})

it('aborts old-session polling and ignores a late response after switching sessions', async () => {
  let resolveOld: ((value: { questions: PendingQuestionRequest[] }) => void) | undefined
  const questions = vi.spyOn(api, 'questions')
    .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    .mockResolvedValue({ questions: [] })
  const view = render(createElement(QuestionPanel, { key: 'old', workspace: '/work', sessionId: 'old', running: false }))
  const oldSignal = questions.mock.calls[0]?.[2]
  view.rerender(createElement(QuestionPanel, { key: 'new', workspace: '/work', sessionId: 'new', running: false }))
  expect(oldSignal?.aborted).toBe(true)
  resolveOld?.({ questions: [request] })
  await waitFor(() => expect(questions).toHaveBeenCalledTimes(2))
  expect(view.queryByRole('form', { name: 'Session question' })).toBeNull()
})

it('pauses polling while the tab is hidden and resumes when visible', async () => {
  const original = document.visibilityState
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  const questions = vi.spyOn(api, 'questions').mockResolvedValue({ questions: [] })
  try {
    render(createElement(QuestionPanel, { workspace: '/work', sessionId: 'session', running: true }))
    expect(questions).not.toHaveBeenCalled()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    fireEvent(document, new Event('visibilitychange'))
    await waitFor(() => expect(questions).toHaveBeenCalledTimes(1))
  } finally {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: original })
  }
})

it('resumes the durable queued answer when a nonblocking question is answered after the run', async () => {
  vi.spyOn(api, 'questions').mockResolvedValue({ questions: [{ ...request, mode: 'nonblocking' }] })
  const answer = vi.spyOn(api, 'answerQuestions').mockResolvedValue({ accepted: true, resumeQueued: true })
  const resume = vi.fn()
  const view = render(createElement(QuestionPanel, { workspace: '/work', sessionId: 'session', running: false, onResumeQueued: resume }))
  const textbox = await view.findByRole('textbox', { name: 'Pick a direction: additional or custom answer' })
  fireEvent.change(textbox, { target: { value: 'Continue my plan' } })
  fireEvent.click(view.getByRole('button', { name: 'Submit answer' }))
  await waitFor(() => expect(resume).toHaveBeenCalledTimes(1))
  expect(answer.mock.calls[0]?.slice(0, 4)).toEqual(['/work', 'session', 'request', [{ questionId: 'direction', text: 'Continue my plan' }]])
  expect(view.queryByRole('form', { name: 'Session question' })).toBeNull()
})

it('asks for a secret in a hidden field and sends Remember only when chosen', async () => {
  const onAnswer = vi.fn().mockResolvedValue(undefined)
  const secretRequest: PendingQuestionRequest = { ...request, questions: [{ id: 'token', question: 'GitHub token', secret: 'GITHUB_TOKEN' }] }
  const view = render(createElement(QuestionCard, { request: secretRequest, onAnswer }))
  const field = view.getByLabelText('GitHub token: value for GITHUB_TOKEN')
  expect(field.getAttribute('type')).toBe('password')
  expect(view.queryByRole('textbox')).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'Show value' }))
  expect(field.getAttribute('type')).toBe('text')
  fireEvent.change(field, { target: { value: ' ghp_secret ' } })
  const remember = view.getByRole('button', { name: 'Remember' })
  expect(remember.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(remember)
  expect(remember.getAttribute('aria-pressed')).toBe('true')
  expect(view.getByText(/Saved to this workspace/)).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Submit answer' }))
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith([{ questionId: 'token', text: 'ghp_secret', remember: true }]))
})
