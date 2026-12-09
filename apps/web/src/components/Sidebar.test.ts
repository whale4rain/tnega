// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../lib/api'
import { projectApi } from '../lib/project-api'
import type { ProjectRecord } from '../lib/project-types'
import type { SessionSummary } from '../lib/types'
import { Sidebar, type PickedSession } from './Sidebar'

beforeEach(() => localStorage.clear())
afterEach(() => { cleanup(); vi.restoreAllMocks() })

const session = (id: string, workspace: string, updatedAt: number): SessionSummary =>
  ({ id, title: `Session ${id}`, workspace, createdAt: updatedAt, updatedAt, eventCount: 1 })
const project = (id: string, updatedAt: number, archived = false): ProjectRecord =>
  ({ id, name: `Project ${id}`, coordinatorId: `c-${id}`, createdAt: updatedAt, updatedAt, ...(archived ? { archived } : {}) })

function renderSidebar(overrides: Partial<Parameters<typeof Sidebar>[0]> = {}) {
  const props: Parameters<typeof Sidebar>[0] = {
    workspaces: ['/a', '/b'],
    workspace: '/a',
    onAddWorkspace: vi.fn(),
    onRemoveWorkspace: vi.fn(),
    sessions: [session('a1', '/a', 2), session('a2', '/a', 1)],
    sessionsLoading: false,
    projects: [project('p1', 3)],
    projectsLoading: false,
    mode: 'sessions',
    selectedId: 'a1',
    selectedProjectId: undefined,
    onSelectSession: vi.fn(),
    onSelectProject: vi.fn(),
    onNewSession: vi.fn(),
    onNewProject: vi.fn(),
    onForkSession: vi.fn(),
    onDeleteSession: vi.fn(async () => true),
    onArchiveProject: vi.fn(async () => true),
    onDeleteProject: vi.fn(async () => true),
    onOpenSettings: vi.fn(),
    theme: 'system',
    onThemeChange: vi.fn(),
    onCollapse: vi.fn(),
    ...overrides,
  }
  return { props, view: render(createElement(Sidebar, props)) }
}

it('pins every project, lists every session in Recents newest first, and keeps folders closed until opened', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [session('b1', '/b', 5)] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [project('pb', 9)] })
  const { props, view } = renderSidebar()

  // Projects from every workspace are pinned, newest first, without their workspace.
  await waitFor(() => expect(view.getByText('Project pb')).toBeTruthy())
  const pinned = view.getByRole('region', { name: 'Pinned' })
  expect([...pinned.querySelectorAll('.session-title > span:last-child')].map(node => node.textContent)).toEqual(['Project pb', 'Project p1'])

  // Rows are a title and nothing else when nothing is happening (plain.md): no time, no icon, no dot.
  expect(view.container.querySelector('.session-time')).toBeNull()
  expect(pinned.querySelector('.session-dot')).toBeNull()
  expect(pinned.querySelector('.project-icon')).toBeNull()
  expect(pinned.querySelectorAll('.status-word')).toHaveLength(0)

  // Recents holds every folder's sessions in one list, newest first.
  const recents = view.getByRole('region', { name: 'Recents' })
  await waitFor(() => expect([...recents.querySelectorAll('.session-title > span:last-child')].map(node => node.textContent))
    .toEqual(['Session b1', 'Session a1', 'Session a2']))

  // Folders are closed rows, the one with the newest session first, until opened.
  const folders = view.getByRole('region', { name: 'Folders' })
  const groups = folders.querySelectorAll('.workspace-group')
  expect([...groups].map(group => group.querySelector('.workspace-name')?.textContent)).toEqual(['b', 'a'])
  expect(folders.querySelectorAll('.session-item')).toHaveLength(0)
  fireEvent.click(view.getByRole('button', { name: 'a', expanded: false }))
  expect([...groups[1]!.querySelectorAll('.session-title > span:last-child')].map(node => node.textContent))
    .toEqual(['Session a1', 'Session a2'])

  expect(api.sessions).toHaveBeenCalledWith('/b')
  fireEvent.click(view.getByText('Session b1'))
  expect(props.onSelectSession).toHaveBeenCalledWith('/b', 'b1')
  fireEvent.click(view.getByText('Project pb'))
  expect(props.onSelectProject).toHaveBeenCalledWith('/b', 'pb')
})

it('starts a new session in the default folder and names it plainly', () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const { props, view } = renderSidebar({ workspaces: ['/a', '/home/.tnega/scratch'], defaultWorkspace: '/home/.tnega/scratch' })

  fireEvent.click(view.getByRole('button', { name: 'New session' }))
  expect(props.onNewSession).toHaveBeenCalledWith('/home/.tnega/scratch')
  expect(view.getByText('No folder')).toBeTruthy()
  // The default folder can't be removed from the list.
  fireEvent.click(view.getByRole('button', { name: 'No folder options' }))
  expect(view.getByRole('menuitem', { name: 'New project' })).toBeTruthy()
  expect(view.queryByRole('menuitem', { name: 'Remove from list' })).toBeNull()
})

it('remembers opened folders and folded sections, and keeps archived projects behind "archived"', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const { view } = renderSidebar({ projects: [project('live', 2), project('old', 1, true)] })

  expect(view.queryByText('Project old')).toBeNull()
  fireEvent.click(view.getByText('1 archived'))
  expect(view.getByText('Project old')).toBeTruthy()

  fireEvent.click(view.getByRole('button', { name: 'b', expanded: false }))
  expect(JSON.parse(localStorage.getItem('tnega.sidebar.opened') ?? '[]')).toEqual(['/b'])
  fireEvent.click(view.getByRole('button', { name: 'Recents', expanded: true }))
  expect(view.queryByText('Session a1')).toBeNull()
  cleanup()
  const again = renderSidebar().view
  expect(again.getByRole('button', { name: 'b', expanded: true })).toBeTruthy()
  expect(again.getByRole('button', { name: 'Recents', expanded: false })).toBeTruthy()
})

it('collapses Pinned, shows a few projects before "more", and archives or deletes from the row menu', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const many = Array.from({ length: 11 }, (_, index) => project(`m${index}`, 100 - index))
  many[10] = { ...project('m10', 90), threads: { waiting: 1, failed: 0, working: 0 } }
  const { props, view } = renderSidebar({ projects: many })

  // The one that waits on you rises into Your turn; Pinned shows the first eight of the rest.
  const yours = view.getByRole('region', { name: 'Your turn' })
  expect(yours.querySelectorAll('.project-item')).toHaveLength(1)
  expect(yours.textContent).toContain('Project m10')
  const pinned = view.getByRole('region', { name: 'Pinned' })
  expect(pinned.querySelectorAll('.project-item')).toHaveLength(8)
  fireEvent.click(view.getByText('2 more'))
  expect(pinned.querySelectorAll('.project-item')).toHaveLength(10)

  fireEvent.click(view.getByRole('button', { name: 'Project m0 options' }))
  fireEvent.click(view.getByRole('menuitem', { name: /Delete/ }))
  expect(props.onDeleteProject).toHaveBeenCalledWith('/a', many[0])
  fireEvent.click(view.getByRole('button', { name: 'Project m1 options' }))
  fireEvent.click(view.getByRole('menuitem', { name: /Archive/ }))
  expect(props.onArchiveProject).toHaveBeenCalledWith('/a', many[1])

  fireEvent.click(view.getByRole('button', { name: 'Pinned' }))
  expect(pinned.querySelectorAll('.project-item')).toHaveLength(0)
  expect(JSON.parse(localStorage.getItem('tnega.sidebar.collapsed') ?? '[]')).toEqual(['\0pinned'])
})

it('ends a session row with a word that says what needs you', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const sessions: SessionSummary[] = [
    { ...session('busy', '/a', 3), running: true },
    { ...session('ask', '/a', 2), running: true, waiting: true },
    { ...session('rest', '/a', 1) },
  ]
  const { view } = renderSidebar({ sessions })
  const word = (title: string) => view.getByText(title).closest('.session-item')!.querySelector('.status-word')

  expect(word('Session busy')?.textContent).toBe('Working')
  // An approval card outranks the run it pauses.
  expect(word('Session ask')?.textContent).toBe('Your turn')
  // Nothing happening: no word, no mark.
  expect(word('Session rest')).toBeNull()
  expect(view.container.querySelector('.session-dot, .status-light, .pen-mark')).toBeNull()
})

it('marks where a project\'s pull requests stand', () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const withPrs: ProjectRecord = { ...project('pr', 5), pullRequests: [
    { url: 'https://github.com/o/r/pull/3', number: 3, threadId: 't1', state: 'merged' },
    { url: 'https://github.com/o/r/pull/2', number: 2, threadId: 't2', state: 'open' },
  ] }
  const { view } = renderSidebar({ projects: [withPrs, project('none', 4)] })
  const mark = view.getByRole('img', { name: /PR #3: merged/ })
  expect(mark.className).toContain('pr-open')
  expect(mark.getAttribute('aria-label')).toBe('PR #3: merged\nPR #2: open')
  expect(view.container.querySelectorAll('.pr-mark')).toHaveLength(1)
})

it('keeps showing a workspace\'s lists while the app loads them after a switch', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [session('b1', '/b', 5)] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [project('pb', 9)] })
  const { props, view } = renderSidebar()
  await waitFor(() => expect(view.getByText('Project pb')).toBeTruthy())
  // The app moved to /b; its live lists still hold /a's until they load.
  view.rerender(createElement(Sidebar, { ...props, workspace: '/b', listsReady: false }))
  expect(view.getByText('Project pb')).toBeTruthy()
  expect(view.getByText('Project p1')).toBeTruthy()
  expect(view.getByText('Session a1')).toBeTruthy()
  expect(view.getByText('Session b1')).toBeTruthy()
})

it('starts from three rows like Claude\'s sidebar: New session, Search and Projects; folders open from their own list', () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const onOpenProjects = vi.fn()
  const { props, view } = renderSidebar({ workspaces: ['/a', '/scratch'], defaultWorkspace: '/scratch', onOpenProjects })
  const start = view.getByRole('navigation', { name: 'Start' })
  expect([...start.querySelectorAll('.nav-row')].map(row => row.textContent?.replace(/(Ctrl\+|⌘)K$/, ''))).toEqual(['New session', '', 'Projects'])
  expect(view.getByRole('textbox', { name: 'Search sessions and projects' }).getAttribute('placeholder')).toBe('Search')
  fireEvent.click(view.getByRole('button', { name: 'Projects' }))
  expect(onOpenProjects).toHaveBeenCalled()
  fireEvent.click(view.getByRole('button', { name: 'Open a folder…' }))
  expect(props.onAddWorkspace).toHaveBeenCalled()
  fireEvent.click(view.getByRole('button', { name: 'a options' }))
  fireEvent.click(view.getByRole('menuitem', { name: 'New project' }))
  expect(props.onNewProject).toHaveBeenCalledWith('/a')
  fireEvent.click(view.getByRole('button', { name: 'New session' }))
  expect(props.onNewSession).toHaveBeenCalledWith('/scratch')
})

it('puts sessions that wait on you first, in Your turn, with how long they have waited in the tooltip', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const now = Date.now()
  const { props, view } = renderSidebar({ sessions: [
    { ...session('ask', '/a', now - 2 * 3_600_000), waiting: true },
    session('rest', '/a', now),
  ] })
  const yours = view.getByRole('region', { name: 'Your turn' })
  const list = view.container.querySelector('.session-list')!
  expect(list.firstElementChild).toBe(yours)
  expect(yours.textContent).toContain('Session ask')
  expect(yours.querySelector('.status-word')?.textContent).toBe('Your turn')
  expect(yours.querySelector('.status-word')?.getAttribute('title')).toBe('Waiting on you for 2h')
  // It moves out of its folder's group: one row per session.
  expect(view.getAllByText('Session ask')).toHaveLength(1)
  fireEvent.click(view.getByText('Session ask'))
  expect(props.onSelectSession).toHaveBeenCalledWith('/a', 'ask')
})

it('has no Your turn group when nothing waits on you', () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const { view } = renderSidebar()
  expect(view.queryByRole('region', { name: 'Your turn' })).toBeNull()
})

it('switches between light and dark in the footer; System is left to Settings', () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const { props, view } = renderSidebar({ theme: 'dark' })
  const group = view.getByRole('radiogroup', { name: 'Theme' })
  expect(group.querySelectorAll('[role="radio"]')).toHaveLength(2)
  expect(view.getByRole('radio', { name: 'Dark' }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(view.getByRole('radio', { name: 'Light' }))
  expect(props.onThemeChange).toHaveBeenCalledWith('light')
  expect(view.queryByRole('radio', { name: 'System' })).toBeNull()
})

it('finds sessions by what was said in them and shows the matching line', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [session('b1', '/b', 5)] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const search = vi.spyOn(api, 'searchSessions').mockImplementation(async path =>
    ({ hits: path === '/b' ? [{ id: 'b1', snippet: '…the flaky login test…' }] : [] }))
  const { view } = renderSidebar()
  await waitFor(() => expect(view.getByText('Session b1')).toBeTruthy())

  fireEvent.change(view.getByRole('textbox', { name: 'Search sessions and projects' }), { target: { value: 'Login' } })
  // Titles filter at once; messages are asked of every workspace.
  expect(view.queryByText('Session a1')).toBeNull()
  await waitFor(() => expect(view.getByText('login')).toBeTruthy())
  expect(search).toHaveBeenCalledWith('/a', 'login', expect.any(AbortSignal))
  expect(search).toHaveBeenCalledWith('/b', 'login', expect.any(AbortSignal))
  const row = view.getByText('Session b1').closest('.session-item')!
  expect(row.querySelector('.session-snippet')?.textContent).toBe('…the flaky login test…')
  expect(row.querySelector('mark')?.textContent).toBe('login')

  fireEvent.change(view.getByRole('textbox', { name: 'Search sessions and projects' }), { target: { value: 'zzz' } })
  search.mockResolvedValue({ hits: [] })
  await waitFor(() => expect(view.getByText('Nothing matches “zzz”.')).toBeTruthy())
})

it('still finds a waiting session by message content and shows its matching line in Your turn', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  vi.spyOn(api, 'searchSessions').mockImplementation(async path =>
    ({ hits: path === '/a' ? [{ id: 'ask', snippet: '…approve deploy key…' }] : [] }))
  const { view } = renderSidebar({ sessions: [{ ...session('ask', '/a', 10), waiting: true }] })

  fireEvent.change(view.getByRole('textbox', { name: 'Search sessions and projects' }), { target: { value: 'deploy' } })
  await waitFor(() => expect(view.getByText('deploy')).toBeTruthy())
  const yours = view.getByRole('region', { name: 'Your turn' })
  expect(yours.textContent).toContain('Session ask')
  expect(yours.querySelector('.session-snippet')?.textContent).toBe('…approve deploy key…')
})

it('selects several sessions, across workspaces, and deletes them together', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [session('b1', '/b', 5)] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const onDeleteSessions = vi.fn((picked: PickedSession[]) => Promise.resolve(picked.length > 0))
  const sessions = [session('a1', '/a', 3), session('a2', '/a', 2), session('a3', '/a', 1)]
  const { props, view } = renderSidebar({ sessions, onDeleteSessions })
  await waitFor(() => expect(view.getByText('Session b1')).toBeTruthy())

  fireEvent.click(view.getAllByRole('button', { name: 'Session options' })[1]!)
  fireEvent.click(view.getByRole('menuitem', { name: /Select/ }))
  expect(view.getByText('1 selected')).toBeTruthy()
  // Rows become checkboxes; clicking one picks it instead of opening it, Shift picks a range.
  fireEvent.click(view.getByRole('checkbox', { name: /Session a3/ }), { shiftKey: true })
  expect(view.getByText('3 selected')).toBeTruthy()
  fireEvent.click(view.getByRole('checkbox', { name: /Session b1/ }))
  expect(props.onSelectSession).not.toHaveBeenCalled()
  expect(view.getByRole('checkbox', { name: /Session a2/ }).getAttribute('aria-checked')).toBe('true')

  fireEvent.click(view.getByRole('button', { name: /Delete/ }))
  await waitFor(() => expect(view.queryByRole('toolbar')).toBeNull())
  const picked = onDeleteSessions.mock.calls[0]![0]
  expect(picked.map(item => `${item.path}:${item.session.id}`).sort()).toEqual(['/a:a1', '/a:a2', '/a:a3', '/b:b1'])
})

it('keeps the selection when the delete is cancelled, and Escape leaves it', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const onDeleteSessions = vi.fn((picked: PickedSession[]) => Promise.resolve(picked.length < 0))
  const { view } = renderSidebar({ onDeleteSessions })

  fireEvent.click(view.getByRole('button', { name: 'a options' }))
  fireEvent.click(view.getByRole('menuitem', { name: /Select sessions/ }))
  fireEvent.click(view.getByRole('button', { name: 'Select all' }))
  expect(view.getByText('2 selected')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: /Delete/ }))
  await waitFor(() => expect(view.getByRole('button', { name: /Delete/ }).hasAttribute('disabled')).toBe(false))
  expect(onDeleteSessions).toHaveBeenCalled()
  expect(view.getByText('2 selected')).toBeTruthy()

  fireEvent.keyDown(window, { key: 'Escape' })
  expect(view.queryByRole('toolbar')).toBeNull()
  expect(view.getAllByRole('button', { name: 'Session options' })).toHaveLength(2)
})

it('refreshes every list when it opens and when the window comes back', async () => {
  const sessions = vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const onRefresh = vi.fn()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    renderSidebar({ onRefresh })
    expect(onRefresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(sessions).toHaveBeenCalledTimes(1))

    // Too soon after the last refresh: nothing happens.
    window.dispatchEvent(new Event('focus'))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + 5_000)
    window.dispatchEvent(new Event('focus'))
    expect(onRefresh).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(sessions).toHaveBeenCalledTimes(2))
    expect(sessions).toHaveBeenLastCalledWith('/b')
  } finally {
    vi.useRealTimers()
  }
})

it('stays mounted while folded: keeps its search, takes no focus, and refreshes when it opens again', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const onRefresh = vi.fn()
  const { props, view } = renderSidebar({ onRefresh })
  expect(onRefresh).toHaveBeenCalledTimes(1)
  const search = view.getByLabelText('Search sessions and projects') as HTMLInputElement
  fireEvent.change(search, { target: { value: 'a2' } })

  view.rerender(createElement(Sidebar, { ...props, open: false }))
  const aside = view.container.querySelector('aside')
  expect(aside?.classList.contains('is-closed')).toBe(true)
  expect(aside?.hasAttribute('inert')).toBe(true)
  expect(onRefresh).toHaveBeenCalledTimes(1)

  view.rerender(createElement(Sidebar, { ...props, open: true }))
  expect(aside?.hasAttribute('inert')).toBe(false)
  expect(search.value).toBe('a2')
  expect(onRefresh).toHaveBeenCalledTimes(2)
})

it('copies a session link the agent can read, or the bare id, from the session menu', async () => {
  vi.spyOn(api, 'sessions').mockResolvedValue({ sessions: [] })
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const writeText = vi.fn(() => Promise.resolve())
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  try {
    const { view } = renderSidebar({ workspaces: ['/a'] })
    await waitFor(() => expect(view.getByText('Session a1')).toBeTruthy())
    fireEvent.click(view.getAllByRole('button', { name: 'Session options' })[0]!)
    fireEvent.click(view.getByRole('menuitem', { name: /Copy link/ }))
    expect(writeText).toHaveBeenLastCalledWith('tnega://session/a1?workspace=%2Fa')
    fireEvent.click(view.getAllByRole('button', { name: 'Session options' })[0]!)
    fireEvent.click(view.getByRole('menuitem', { name: /Copy ID/ }))
    expect(writeText).toHaveBeenLastCalledWith('a1')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('lists a linked server\'s workspaces with the server\'s name and says when it is away', async () => {
  const remote = '@s1:/home/ada/app'
  vi.spyOn(api, 'sessions').mockImplementation(async path => ({ sessions: path === remote ? [session('r1', remote, 7)] : [] }))
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const onOpenServers = vi.fn()
  const { props, view } = renderSidebar({
    workspaces: ['/a', remote],
    projects: [],
    onOpenServers,
    sources: [
      { server: { id: 's1', label: 'Lab', url: 'https://lab.example', signIn: true, signedIn: true }, state: 'away', workspaces: [remote], error: 'timed out' },
      { server: { id: 's2', label: 'Office', url: 'https://office.example', signIn: true, signedIn: false }, state: 'signed-out', workspaces: [] },
    ],
  })
  expect(await view.findByText('Session r1')).toBeTruthy()
  const group = view.getByRole('button', { name: 'app on Lab, offline' })
  expect(group.textContent).toContain('Lab · offline')
  expect(group.getAttribute('title')).toBe('Lab: /home/ada/app (timed out)')
  // A server's folder is not removed from here; this computer's folder still is.
  expect(view.getByRole('button', { name: 'New session in app on Lab' })).toBeTruthy()
  fireEvent.click(view.getByText('Session r1'))
  expect(props.onSelectSession).toHaveBeenCalledWith(remote, 'r1')
  // A server with nothing to list says why and offers the sign-in.
  expect(view.getByText('Office')).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Sign in to Office' }))
  expect(onOpenServers).toHaveBeenCalled()
})

it('says a server is away instead of showing its group as empty', async () => {
  const remote = '@s1:/home/ada'
  vi.spyOn(api, 'sessions').mockRejectedValue(new Error('unreachable'))
  vi.spyOn(projectApi, 'list').mockResolvedValue({ projects: [] })
  const { view } = renderSidebar({
    workspaces: ['/a', remote],
    projects: [],
    sources: [{ server: { id: 's1', label: 'Lab', url: 'https://lab.example', signIn: true, signedIn: true }, state: 'away', workspaces: [remote] }],
  })
  fireEvent.click(await view.findByRole('button', { name: 'ada on Lab, offline' }))
  expect(await view.findByText("Can't reach Lab right now.")).toBeTruthy()
})
