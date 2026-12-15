// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, streamRun } from '../lib/api'
import { PROCESS_VIEW_KEY } from '../lib/process-view'
import type { SessionDetail } from '../lib/types'
import { Conversation } from './Conversation'

vi.mock('../lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/api')>(),
  streamRun: vi.fn(),
}))
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear() })

function mount() {
  const detail: SessionDetail = {
    summary: { id: 'session', title: 'Test session', workspace: '/work', createdAt: 1, updatedAt: 1, eventCount: 0 },
    events: [], context: { tokens: 0, limit: 0, ratio: 0 },
    metrics: { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 }, running: false,
  }
  vi.spyOn(api, 'session').mockResolvedValue(detail)
  vi.spyOn(api, 'questions').mockResolvedValue({ questions: [] })
  vi.mocked(streamRun).mockImplementation((_workspace, _id, _prompt, onEvent) => {
    onEvent({ type: 'message_start', id: 'live' })
    onEvent({ type: 'message_delta', id: 'live', delta: 'Reading the sources first.' })
    onEvent({ type: 'message_stop', id: 'live', finishReason: 'tool_calls' })
    onEvent({ type: 'tool/start', index: 0, call: { id: 'read', name: 'read_file', arguments: { path: 'a.ts' } } })
    return new Promise(() => {})
  })
  return render(createElement(Conversation, {
    workspace: '/work', sessionId: 'session', config: undefined,
    draftSettings: { agentType: 'general', mode: 'auto', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' },
    onDraftSettingsChange: vi.fn(), onSessionCreated: vi.fn(), onSessionsChanged: vi.fn(),
    onSessionDeleted: vi.fn(), onOpenSettings: vi.fn(), onOpenSubagent: vi.fn(), onOpenFile: vi.fn(),
    sidebarOpen: true, onToggleSidebar: vi.fn(),
  }))
}

it('folds the live steps from the Working line and keeps the choice for later turns', async () => {
  const view = mount()
  await view.findByText('Test session')
  expect(view.queryByRole('button', { name: /^Working/ })).toBeNull()
  const input = view.getByRole('textbox', { name: 'Message' })
  fireEvent.change(input, { target: { value: 'start' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  // Default: the process streams in as it happens, its steps open under one Working line.
  expect(await view.findByText('Reading the sources first.')).toBeTruthy()
  const turn = view.container.querySelector('.agent-turn.is-live')!
  const head = await view.findByRole('button', { name: /^Working/ })
  expect(turn.contains(head)).toBe(true)
  expect(head.getAttribute('aria-expanded')).toBe('true')
  expect(view.getByRole('button', { name: /Reading a\.ts/ })).toBeTruthy()
  fireEvent.click(head)
  await waitFor(() => expect(view.queryByText('Reading the sources first.')).toBeNull())
  expect(view.getByRole('button', { name: /^Working/ }).getAttribute('aria-expanded')).toBe('false')
  expect(localStorage.getItem(PROCESS_VIEW_KEY)).toBe('answer')
  fireEvent.click(view.getByRole('button', { name: /^Working/ }))
  expect(await view.findByText('Reading the sources first.')).toBeTruthy()
  expect(localStorage.getItem(PROCESS_VIEW_KEY)).toBe('steps')
})
