// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { api, streamRun } from '../lib/api'
import type { SessionDetail } from '../lib/types'
import { Conversation } from './Conversation'

vi.mock('../lib/api', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/api')>(),
  streamRun: vi.fn(),
}))
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const PENDING = 'Steering · the agent reads it at its next step'

function detail(running: boolean): SessionDetail {
  return {
    summary: { id: 'session', title: 'Test session', workspace: '/work', createdAt: 1, updatedAt: 1, eventCount: 0 },
    events: [], context: { tokens: 0, limit: 0, ratio: 0 },
    metrics: { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0 }, running,
  }
}

it('shows a steer as a waiting bubble, with no notice, and a background run inside the box', async () => {
  vi.spyOn(api, 'session').mockResolvedValue(detail(true))
  vi.spyOn(api, 'questions').mockResolvedValue({ questions: [] })
  vi.spyOn(api, 'steer').mockResolvedValue({ accepted: true })
  vi.mocked(streamRun).mockImplementation(() => new Promise(() => {}))
  const view = render(createElement(Conversation, {
    workspace: '/work', sessionId: 'session', config: undefined,
    draftSettings: { agentType: 'general', permission: 'read-only', reasoningEffort: 'default' },
    onDraftSettingsChange: vi.fn(), onSessionCreated: vi.fn(), onSessionsChanged: vi.fn(),
    onSessionDeleted: vi.fn(), onOpenSettings: vi.fn(), onOpenSubagent: vi.fn(), onOpenFile: vi.fn(),
    sidebarOpen: true, onToggleSidebar: vi.fn(),
  }))
  await view.findByText('Test session')
  // Running without this view streaming it: the composer says so, no notice in the transcript.
  expect((await view.findByText('Running in the background · updates appear here')).closest('.composer')).toBeTruthy()

  const input = view.getByRole('textbox')
  fireEvent.change(input, { target: { value: 'change direction' } })
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
  const note = await view.findByText(PENDING)
  expect(note.closest('.user-row')?.classList.contains('is-pending')).toBe(true)
  expect(view.queryByText('Steering sent. The agent will read it at the next step.')).toBeNull()
  expect(view.container.querySelector('.notice')).toBeNull()
})
