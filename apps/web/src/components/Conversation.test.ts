// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import type { SessionDetail, SessionEvent } from '../lib/types'
import { Conversation } from './Conversation'

vi.mock('./Composer', () => ({ Composer: () => null, SessionControls: () => null }))
afterEach(() => { cleanup(); vi.restoreAllMocks() })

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
