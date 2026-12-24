// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, streamRun } from '../lib/api'
import type { SessionDetail, SessionEvent } from '../lib/types'
import { Conversation } from './Conversation'

vi.mock('../lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/api')>(),
  streamRun: vi.fn(),
}))
let lastSubmitResult: Promise<boolean> | undefined
vi.mock('./Composer', () => ({
  Composer: ({ onSubmit, running, onStop }: { onSubmit: (text: string) => Promise<boolean>; running: boolean; onStop?: () => void }) =>
    createElement('div', null,
      createElement('button', { type: 'button', onClick: () => { lastSubmitResult = onSubmit('Hello from Home') } }, 'Mock send'),
      running && onStop ? createElement('button', { type: 'button', onClick: onStop }, 'Mock stop') : null,
    ),
  SessionControls: () => null,
}))
afterEach(() => { lastSubmitResult = undefined; cleanup(); vi.restoreAllMocks(); vi.mocked(streamRun).mockReset() })

it('loads the human transcript and collapses completed runs even when model surface is populated', async () => {
  const events: SessionEvent[] = [
    { id: 'start', seq: 1, ts: 1, type: 'turn/start', payload: { turn: 1 } },
    { id: 'user', seq: 2, ts: 2, type: 'user/message', payload: { content: 'Check the project' } },
    { id: 'process', seq: 3, ts: 3, type: 'assistant/message', payload: { content: 'Inspecting the project.' } },
    { id: 'answer', seq: 4, ts: 4, type: 'assistant/message', payload: { content: 'All checks passed.' } },
    { id: 'end', seq: 5, ts: 5, type: 'turn/end', payload: { turn: 1, finishReason: 'stop' } },
    { id: 'summary', seq: 6, ts: 6, type: 'meta', payload: { kind: 'run/summary', turn: 1, summary: 'All checks passed.', sourceMessageId: 'answer' } },
  ]
  const detail: SessionDetail = {
    summary: { id: 'session', title: 'Test session', workspace: '/work', createdAt: 1, updatedAt: 6, eventCount: 6 },
    events,
    context: { tokens: 0, limit: 0, ratio: 0 },
    metrics: { responses: 2, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
    running: false,
  }
  vi.spyOn(api, 'session').mockResolvedValue(detail)
  vi.spyOn(api, 'questions').mockResolvedValue({ questions: [{
    requestId: 'question', agentId: 'session', createdAt: 5, status: 'pending', mode: 'nonblocking',
    questions: [{ id: 'opinion', question: '你更喜欢哪个方向？' }],
  }] })
  const view = render(createElement(Conversation, {
    workspace: '/work', sessionId: 'session', config: undefined,
    draftSettings: { agentType: 'general', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' },
    onDraftSettingsChange: vi.fn(), onSessionCreated: vi.fn(), onSessionsChanged: vi.fn(),
    onSessionDeleted: vi.fn(), onOpenSettings: vi.fn(), onOpenSubagent: vi.fn(), onOpenFile: vi.fn(),
    sidebarOpen: true, onToggleSidebar: vi.fn(),
  }))
  expect(await view.findByText('All checks passed.')).toBeTruthy()
  const folder = view.container.querySelector('.conv-folder')
  expect(folder?.textContent).toBe('work')
  expect(folder?.getAttribute('title')).toBe('/work')
  expect(view.queryByText('Inspecting the project.')).toBeNull()
  expect(await view.findByRole('textbox', { name: '你更喜欢哪个方向？: additional or custom answer' })).toBeTruthy()
  const toggle = view.getByRole('button', { name: 'Show details' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect(view.getByText('Inspecting the project.')).toBeTruthy()
})

it('omits the folder label when workspaceLabel is empty', async () => {
  const detail: SessionDetail = {
    summary: { id: 'session', title: 'Scratch', workspace: '/scratch', createdAt: 1, updatedAt: 2, eventCount: 1 },
    events: [{ id: 'user', seq: 1, ts: 1, type: 'user/message', payload: { content: 'Hi' } }],
    context: { tokens: 0, limit: 0, ratio: 0 },
    metrics: { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
    running: false,
  }
  vi.spyOn(api, 'session').mockResolvedValue(detail)
  vi.spyOn(api, 'questions').mockResolvedValue({ questions: [] })
  const view = render(createElement(Conversation, {
    workspace: '/scratch', sessionId: 'session', workspaceLabel: '', config: undefined,
    draftSettings: { agentType: 'general', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' },
    onDraftSettingsChange: vi.fn(), onSessionCreated: vi.fn(), onSessionsChanged: vi.fn(),
    onSessionDeleted: vi.fn(), onOpenSettings: vi.fn(), onOpenSubagent: vi.fn(), onOpenFile: vi.fn(),
    sidebarOpen: true, onToggleSidebar: vi.fn(),
  }))
  expect(await view.findByText('Scratch')).toBeTruthy()
  expect(view.container.querySelector('.conv-folder')).toBeNull()
})

it('paints the optimistic user message and thinking state immediately on Home before createSession resolves', async () => {
  let resolveCreate!: (value: { session: SessionDetail['summary'] }) => void
  const created: SessionDetail['summary'] = {
    id: 'new-1', title: 'New session', workspace: '/work', createdAt: 1, updatedAt: 1, eventCount: 0,
  }
  vi.spyOn(api, 'createSession').mockImplementation(() => new Promise(resolve => { resolveCreate = resolve }))
  vi.spyOn(api, 'patchSession').mockResolvedValue({ summary: created })
  vi.spyOn(api, 'questions').mockResolvedValue({ questions: [] })
  vi.mocked(streamRun).mockImplementation(() => new Promise<void>(() => {}))
  const onSessionCreated = vi.fn()
  const view = render(createElement(Conversation, {
    workspace: '/work', sessionId: undefined, config: undefined,
    draftSettings: { agentType: 'general', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' },
    onDraftSettingsChange: vi.fn(), onSessionCreated, onSessionsChanged: vi.fn(),
    onSessionDeleted: vi.fn(), onOpenSettings: vi.fn(), onOpenSubagent: vi.fn(), onOpenFile: vi.fn(),
    onTemporaryChat: vi.fn(),
    sidebarOpen: true, onToggleSidebar: vi.fn(),
  }))

  expect(view.container.querySelector('.conversation.is-welcome')).toBeTruthy()
  expect(view.getByText('Temporary chat')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Mock send' }))

  // Immediately visible before api.createSession resolves, and send resolves true
  // right away so PromptBox clears the draft and shows Stop instead of stale text.
  expect(view.container.querySelector('.conversation.is-welcome')).toBeNull()
  expect(view.getByText('Hello from Home')).toBeTruthy()
  expect(view.getByText('Working')).toBeTruthy()
  expect(view.getByRole('button', { name: 'Mock stop' })).toBeTruthy()
  expect(view.queryByText('Temporary chat')).toBeNull()
  expect(onSessionCreated).not.toHaveBeenCalled()
  expect(await lastSubmitResult).toBe(true)

  resolveCreate({ session: created })
  await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith(created))
  await waitFor(() => expect(streamRun).toHaveBeenCalledOnce())
  // Still exactly one user bubble (no duplicate on promotion).
  expect(view.getAllByText('Hello from Home')).toHaveLength(1)
})

it('rolls back the optimistic message and restores Welcome if createSession fails', async () => {
  let rejectCreate!: (reason: Error) => void
  vi.spyOn(api, 'createSession').mockImplementation(() => new Promise((_resolve, reject) => { rejectCreate = reject }))
  const onSessionCreated = vi.fn()
  const view = render(createElement(Conversation, {
    workspace: '/work', sessionId: undefined, config: undefined,
    draftSettings: { agentType: 'general', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' },
    onDraftSettingsChange: vi.fn(), onSessionCreated, onSessionsChanged: vi.fn(),
    onSessionDeleted: vi.fn(), onOpenSettings: vi.fn(), onOpenSubagent: vi.fn(), onOpenFile: vi.fn(),
    sidebarOpen: true, onToggleSidebar: vi.fn(),
  }))

  fireEvent.click(view.getByRole('button', { name: 'Mock send' }))
  expect(view.getByText('Hello from Home')).toBeTruthy()
  expect(view.container.querySelector('.conversation.is-welcome')).toBeNull()

  rejectCreate(new Error('server offline'))
  expect(await view.findByRole('alert')).toBeTruthy()
  expect(view.getByRole('alert').textContent).toContain('server offline')
  expect(view.queryByText('Hello from Home')).toBeNull()
  expect(view.container.querySelector('.conversation.is-welcome')).toBeTruthy()
  expect(onSessionCreated).not.toHaveBeenCalled()
})
