// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ProjectRecord, ProjectThreadEntry } from '../lib/project-types'
import type { AgentType, SessionSummary } from '../lib/types'
import type { WorkspaceLists } from '../lib/work-lists'
import { Sidebar, type SidebarProps } from './Sidebar'

beforeEach(() => localStorage.clear())
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const session = (id: string, workspace: string, updatedAt: number, extra: Partial<SessionSummary> = {}): SessionSummary =>
  ({ id, title: `Task ${id}`, workspace, createdAt: updatedAt, updatedAt, eventCount: 1, ...extra })
const thread = (id: string, state: string, updatedAt: number, extra: Partial<ProjectThreadEntry> = {}): ProjectThreadEntry =>
  ({ id, label: `Thread ${id}`, state, working: false, updatedAt, ...extra })
const project = (id: string, updatedAt: number, threadList: ProjectThreadEntry[] = [], extra: Partial<ProjectRecord> = {}): ProjectRecord =>
  ({ id, name: `Project ${id}`, coordinatorId: `c-${id}`, createdAt: updatedAt, updatedAt, threadList, ...extra })

const now = Date.now()

function renderSidebar(overrides: Partial<SidebarProps> = {}) {
  const lists: WorkspaceLists[] = [
    {
      path: '/a',
      loading: false,
      sessions: [
        session('code', '/a', now - 1000),
        session('doc', '/a', now - 2000, { agentType: 'work' }),
        session('ask', '/a', now - 3000, { waiting: true }),
      ],
      projects: [
        project('p1', now, [thread('t1', 'idle', now - 60_000, { asking: 'Beta or stable?' }), thread('t2', 'working', now - 5000, { working: true })]),
        project('p2', now - 10_000, [thread('t3', 'working', now - 5000, { working: true }), thread('t4', 'working', now - 6000, { working: true })]),
      ],
    },
    { path: '/b', loading: false, sessions: [session('far', '/b', now - 500)], projects: [] },
  ]
  const props: SidebarProps = {
    lists,
    workspace: '/a',
    kind: 'coding',
    onKindChange: vi.fn(),
    view: { kind: 'home' },
    onHome: vi.fn(),
    onNewTask: vi.fn(),
    onSearch: vi.fn(),
    onSelectSession: vi.fn(),
    onSelectProject: vi.fn(),
    onNewProject: vi.fn(),
    onForkSession: vi.fn(),
    onDeleteSession: vi.fn(async () => true),
    onDeleteSessions: vi.fn(async () => true),
    onArchiveProject: vi.fn(async () => true),
    onDeleteProject: vi.fn(async () => true),
    onOpenSettings: vi.fn(),
    onCollapse: vi.fn(),
    ...overrides,
  }
  return { props, view: render(createElement(Sidebar, props)) }
}

const titles = (root: Element) => [...root.querySelectorAll('.side-row-title')].map(node => node.textContent)

it('lists loose tasks of the chosen kind from every folder, newest first, under the kind\'s name', () => {
  const { view, props } = renderSidebar()
  const tasks = view.getByRole('region', { name: 'Tasks' })
  expect(titles(tasks)).toEqual(['Task far', 'Task code', 'Task ask'])
  fireEvent.click(view.getByRole('radio', { name: 'Docs' }))
  expect(props.onKindChange).toHaveBeenCalledWith('work' satisfies AgentType)
  cleanup()
  const docs = renderSidebar({ kind: 'work' }).view.getByRole('region', { name: 'Docs' })
  expect(titles(docs)).toEqual(['Task doc'])
})

it('opens a project that needs you, with its Chat first and a grey line only on the row that needs you', () => {
  const { view, props } = renderSidebar()
  const projects = view.getByRole('region', { name: 'Projects' })
  // p1 needs you, so it is open; p2 only works, so it stays folded with one grey signal and a count.
  expect(view.getByRole('button', { name: 'Project p1', expanded: true })).toBeTruthy()
  const folded = view.getByRole('button', { name: 'Project p2, 2 working', expanded: false })
  expect(folded.querySelector('.signal-working .signal-count')?.textContent).toBe('2')
  expect(titles(projects)).toEqual(['Project p1', 'Chat', 'Thread t1', 'Thread t2', 'Project p2'])
  expect(projects.querySelectorAll('.side-row-detail')).toHaveLength(1)
  expect(projects.querySelector('.needs-you .side-row-detail')?.textContent).toBe('Beta or stable?')
  expect(projects.querySelectorAll('.signal-you')).toHaveLength(1)

  fireEvent.click(view.getByRole('button', { name: 'Project p1 chat' }))
  expect(props.onSelectProject).toHaveBeenCalledWith('/a', 'p1', undefined)
  fireEvent.click(view.getByRole('button', { name: /^Thread t1, Needs you/ }))
  expect(props.onSelectProject).toHaveBeenCalledWith('/a', 'p1', 't1')

  // Folding is remembered.
  fireEvent.click(view.getByRole('button', { name: 'Project p1', expanded: true }))
  expect(JSON.parse(localStorage.getItem('tnega.sidebar.projects') ?? '{}')).toEqual({ '/a\0p1': false })
  expect(view.queryByRole('button', { name: 'Project p1 chat' })).toBeNull()
})

it('counts everything that needs you on Home, across kinds and projects', () => {
  const { view, props } = renderSidebar()
  const home = view.getByRole('button', { name: 'Home, 2 need you' })
  expect(home.getAttribute('aria-current')).toBe('page')
  fireEvent.click(home)
  expect(props.onHome).toHaveBeenCalled()
})

it('marks the open task and keeps rows to one signal: a dot while it needs you or works, else the time', () => {
  const { view } = renderSidebar({ view: { kind: 'session', path: '/a', id: 'code' } })
  const tasks = view.getByRole('region', { name: 'Tasks' })
  const open = view.getByRole('button', { name: 'Task code, Done' })
  expect(open.getAttribute('aria-current')).toBe('page')
  expect(open.querySelector('.signal-time')?.textContent).toBe('now')
  expect(view.getByRole('button', { name: 'Task ask, Needs you' }).querySelector('.signal-you')).toBeTruthy()
  expect(tasks.querySelectorAll('.status-word')).toHaveLength(0)
})

it('picks several tasks for one delete', async () => {
  const { view, props } = renderSidebar()
  fireEvent.click(view.getByRole('button', { name: 'Task code, Done' }), { ctrlKey: true })
  fireEvent.click(view.getByRole('checkbox', { name: 'Task far' }))
  expect(view.getByText('2 selected')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(props.onDeleteSessions).toHaveBeenCalled())
  const batch = vi.mocked(props.onDeleteSessions!).mock.calls[0]![0]
  expect(batch.map(item => item.session.id).sort()).toEqual(['code', 'far'])
})

it('hides archived projects behind a word', () => {
  const lists: WorkspaceLists[] = [{ path: '/a', loading: false, sessions: [], projects: [project('old', 1, [], { archived: true }), project('new', 2)] }]
  const { view } = renderSidebar({ lists })
  const projects = view.getByRole('region', { name: 'Projects' })
  expect(titles(projects)).toEqual(['Project new'])
  fireEvent.click(view.getByRole('button', { name: '1 archived' }))
  expect(titles(projects)).toEqual(['Project new', 'Project old (archived)'])
})

it('shows count 1 on a folded project group with a single active thread', () => {
  const lists: WorkspaceLists[] = [{
    path: '/a', loading: false, sessions: [],
    projects: [project('solo', now, [thread('t1', 'working', now, { working: true })])],
  }]
  const { view } = renderSidebar({ lists })
  const folded = view.getByRole('button', { name: 'Project solo, 1 working', expanded: false })
  expect(folded.querySelector('.signal-working .signal-count')?.textContent).toBe('1')
})
