import { Check, ChevronDown, ChevronRight, FolderKanban, Inbox, MoreHorizontal, Search, SquarePen, X } from 'lucide-react'
import { Fragment, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useMediaQuery } from '../lib/panels'
import { useSwipeClose } from '../lib/swipe'
import { PullRequestMark } from './PullRequestMark'
import { api } from '../lib/api'
import { useHost } from '../lib/host'
import { sessionLink } from '@tnega/client/session-link'
import { copyToClipboard, folderName, relativeTime, useScrollFade, type ThemePreference } from '../lib/hooks'
import { projectApi } from '../lib/project-api'
import { projectLight } from '../lib/project-model'
import { STATUS_WORD, StatusWord, TONE_STATUS, type StatusKind } from './StatusWord'
import type { ProjectRecord } from '../lib/project-types'
import type { SessionSearchHit, SessionSummary } from '../lib/types'
import { Menu, SHEET_QUERY } from './Menu'
import { UpdateButton } from './UpdateButton'
import type { DesktopUpdates } from '../lib/desktop-updates'
import { sourceOf, stateText, type ServerSource } from '../lib/servers'

/** Sessions shown per workspace, and projects under Pinned, before "N more". */
/** The shortcut that focuses search, as this platform writes it. */
const MOD = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'
const VISIBLE_SESSIONS = 8
const VISIBLE_PROJECTS = 8
/** Rows in Recents before "Show more". */
const VISIBLE_RECENTS = 12
/** Sections the person folded: Pinned, Folders and Recents (open by default). */
const COLLAPSED_KEY = 'tnega.sidebar.collapsed'
/** Folder sections the person opened (closed by default, plain.md "The frame"). */
const OPENED_KEY = 'tnega.sidebar.opened'
/** Pinned's, Recents' and Folders' entries in the collapsed set; no workspace path starts with a NUL. */
const PINNED_KEY = '\0pinned'
const RECENTS_KEY = '\0recents'
const FOLDERS_KEY = '\0folders'
/** Message search starts at this many characters; titles filter from the first. */
const SEARCH_MIN = 2
/** Coming back to the window refreshes the lists at most this often. */
const REFRESH_GAP_MS = 3_000

/** A session picked for a batch action, with the workspace it lives in. */
export interface PickedSession {
  path: string
  session: SessionSummary
}

const pickKey = (path: string, id: string) => `${path}\0${id}`

interface WorkspaceLists {
  sessions: SessionSummary[]
  projects: ProjectRecord[]
  loading: boolean
}

function readSet(key: string): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return new Set(Array.isArray(stored) ? stored.filter((item): item is string => typeof item === 'string') : [])
  } catch {
    return new Set()
  }
}

/**
 * The sidebar, laid out like Claude's app (plain.md, "The frame"): the brand row; three
 * navigation rows (New session, Search, Projects, and Desk where there is one); then the
 * sections: Your turn (anything that waits on you), Pinned (every project from every
 * folder), Folders (one section per folder, closed until opened, with its own menu), and
 * Recents (every session from every folder, newest first). Settings and Light / Dark sit in
 * the footer.
 *
 * The current workspace's lists come from the app (they stay live) once they
 * have loaded for it; the others, and the current one until then, come from
 * the sidebar's own copy, so moving to another workspace never blanks a list.
 * Opening the sidebar and coming back to the window refresh every list.
 *
 * Search is the Search row itself: typing filters titles at once and, from two
 * characters, also finds sessions by what was said in them; those rows show the
 * matching line. While searching, Recents holds every match and the folder
 * sections step aside. "Select" turns rows into checkboxes for deleting several
 * sessions at once.
 */
export function Sidebar({
  workspaces,
  defaultWorkspace,
  workspace,
  onAddWorkspace,
  onRemoveWorkspace,
  sessions,
  sessionsLoading,
  projects,
  projectsLoading,
  listsReady = true,
  mode,
  selectedId,
  selectedProjectId,
  onSelectSession,
  onSelectProject,
  onNewSession,
  onNewProject,
  onForkSession,
  onDeleteSession,
  onDeleteSessions,
  onRefresh,
  focusSearch = 0,
  onArchiveProject,
  onDeleteProject,
  onOpenSettings,
  theme,
  onThemeChange,
  onCollapse,
  onOpenProjects,
  updates,
  open = true,
  sources = [],
  onOpenServers,
}: {
  workspaces: string[]
  /** Where a new session starts when no folder is chosen; listed with the others. */
  defaultWorkspace?: string | undefined
  workspace: string | undefined
  onAddWorkspace: () => void
  onRemoveWorkspace: (path: string) => void
  sessions: SessionSummary[]
  sessionsLoading: boolean
  projects: ProjectRecord[]
  projectsLoading: boolean
  /** The live lists belong to `workspace`; false right after a switch, until they load. Defaults to true. */
  listsReady?: boolean
  mode: 'sessions' | 'projects'
  selectedId: string | undefined
  selectedProjectId: string | undefined
  onSelectSession: (workspace: string, id: string) => void
  onSelectProject: (workspace: string, id: string) => void
  onNewSession: (workspace: string) => void
  onNewProject: (workspace: string) => void
  onForkSession: (workspace: string, id: string) => void
  /** Resolves true when the session was deleted. */
  onDeleteSession: (workspace: string, session: SessionSummary) => Promise<boolean>
  /** Asks first; resolves true when any of them was deleted. */
  onDeleteSessions?: (sessions: PickedSession[]) => Promise<boolean>
  /** Reloads the current workspace's live lists; called when the sidebar opens and when the window comes back. */
  onRefresh?: () => void
  /** Bumped to move the focus into the search box. */
  focusSearch?: number
  /** Resolves true when the project changed. */
  onArchiveProject: (workspace: string, project: ProjectRecord) => Promise<boolean>
  /** Asks first; resolves true when the project was deleted. */
  onDeleteProject: (workspace: string, project: ProjectRecord) => Promise<boolean>
  onOpenSettings: () => void
  theme: ThemePreference
  onThemeChange: (theme: ThemePreference) => void
  onCollapse: () => void
  /** Opens the Projects page; the Projects row is left out without it. */
  onOpenProjects?: (() => void) | undefined
  /** Desktop self-update; absent in the browser. */
  updates?: DesktopUpdates | undefined
  /**
   * False while folded away. The app keeps the sidebar mounted so folding it is a slide, not a
   * rebuild: its search, scroll and expanded groups survive, and reopening refreshes in place.
   */
  open?: boolean
  /** Linked servers; their workspaces are in `workspaces` (`@id:/path`) and their groups name the server. */
  sources?: readonly ServerSource[]
  /** Where to sign in to a linked server or link one: Settings → Servers. */
  onOpenServers?: () => void
}) {
  const host = useHost()
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState(() => readSet(COLLAPSED_KEY))
  const [opened, setOpened] = useState(() => readSet(OPENED_KEY))
  const [others, setOthers] = useState<Record<string, WorkspaceLists>>({})
  const searchBox = useRef<HTMLInputElement>(null)

  const flip = (key: string, storage: string, set: typeof setCollapsed) => set(current => {
    const next = new Set(current)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    try {
      localStorage.setItem(storage, JSON.stringify([...next]))
    } catch { /* storage is optional */ }
    return next
  })
  /** Folds Pinned or Recents. */
  const toggle = (key: string) => flip(key, COLLAPSED_KEY, setCollapsed)
  /** Opens or closes a folder's section. */
  const toggleFolder = (path: string) => flip(path, OPENED_KEY, setOpened)

  const load = (path: string) => {
    setOthers(current => ({ ...current, [path]: { sessions: current[path]?.sessions ?? [], projects: current[path]?.projects ?? [], loading: true } }))
    void Promise.all([
      api.sessions(path).then(result => result.sessions, () => []),
      projectApi.list(path).then(result => result.projects, () => []),
    ]).then(([loadedSessions, loadedProjects]) => {
      setOthers(current => ({ ...current, [path]: { sessions: loadedSessions, projects: loadedProjects, loading: false } }))
    })
  }

  // Keep a copy of the live lists: when the app moves to another workspace they become that workspace's copy,
  // shown until the next refresh instead of a blank list.
  const live = listsReady && workspace && !sessionsLoading && !projectsLoading ? { path: workspace, sessions, projects } : undefined
  const [kept, setKept] = useState(live)
  if (live && (kept?.path !== live.path || kept.sessions !== live.sessions || kept.projects !== live.projects)) setKept(live)
  const [shown, setShown] = useState(workspace)
  if (shown !== workspace) {
    setShown(workspace)
    if (kept && kept.path === shown) {
      setOthers(current => ({ ...current, [kept.path]: { sessions: kept.sessions, projects: kept.projects, loading: false } }))
    }
  }

  // Load each other workspace once, collapsed or not, so Pinned lists all projects; reopening the sidebar refreshes them.
  const pending = workspaces.filter(path => path !== workspace && !others[path])
  useEffect(() => {
    for (const path of pending) load(path)
  }, [pending.join('\n')])

  // Opening the sidebar, and coming back to the window, refresh every list: the
  // current one through the app, the others here. Sessions started elsewhere
  // (the terminal, another window) show up without waiting for the poll.
  const lastRefresh = useRef(0)
  const refreshAll = useRef<() => void>(() => {})
  refreshAll.current = () => {
    lastRefresh.current = Date.now()
    onRefresh?.()
    for (const path of workspaces) if (path !== workspace && others[path] && !others[path].loading) load(path)
  }
  const isOpen = useRef(open)
  useEffect(() => {
    if (open && !isOpen.current) refreshAll.current()
    isOpen.current = open
  }, [open])
  useEffect(() => {
    if (open && listsReady && !sessionsLoading && !projectsLoading) onRefresh?.()
    lastRefresh.current = Date.now()
    const onBack = () => {
      if (!isOpen.current || document.visibilityState !== 'visible' || Date.now() - lastRefresh.current < REFRESH_GAP_MS) return
      refreshAll.current()
    }
    window.addEventListener('focus', onBack)
    document.addEventListener('visibilitychange', onBack)
    return () => {
      window.removeEventListener('focus', onBack)
      document.removeEventListener('visibilitychange', onBack)
    }
  }, [])

  useEffect(() => {
    if (focusSearch) searchBox.current?.focus()
  }, [focusSearch])

  const listsFor = (path: string): WorkspaceLists => path === workspace && live
    ? { sessions, projects, loading: false }
    : others[path] ?? { sessions: [], projects: [], loading: path === workspace }

  const q = query.trim().toLowerCase()

  // What was said in each workspace's sessions, from the server; titles are matched here.
  const [hits, setHits] = useState<{ query: string; byPath: Record<string, Map<string, string>> }>()
  const workspaceKey = workspaces.join('\n')
  useEffect(() => {
    if (q.length < SEARCH_MIN) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void Promise.all(workspaces.map(path => api.searchSessions(path, q, controller.signal)
        .then(result => [path, result.hits] as const, () => [path, [] as SessionSearchHit[]] as const)))
        .then(entries => {
          if (controller.signal.aborted) return
          setHits({ query: q, byPath: Object.fromEntries(entries.map(([path, found]) => [path, new Map(found.map(hit => [hit.id, hit.snippet]))])) })
        })
    }, 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [q, workspaceKey])
  const searchingMessages = q.length >= SEARCH_MIN && hits?.query !== q
  const snippetsFor = (path: string) => q.length >= SEARCH_MIN && hits?.query === q ? hits.byPath[path] : undefined

  // Picking sessions for a batch delete. A pick remembers its workspace, so a batch can span several.
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<Map<string, PickedSession>>(() => new Map())
  const [anchor, setAnchor] = useState<string>()
  const [deleting, setDeleting] = useState(false)
  // The window listener must read the settling state directly: re-subscribing it
  // on every change leaves the old closure answering an Escape pressed in the
  // same beat the batch settled, which reads as "still deleting, ignore it".
  const deletingRef = useRef(false)
  const markDeleting = (value: boolean) => {
    deletingRef.current = value
    setDeleting(value)
  }
  const stopSelecting = () => {
    setSelecting(false)
    setPicked(new Map())
    setAnchor(undefined)
  }
  const startSelecting = (first?: PickedSession) => {
    setSelecting(true)
    setPicked(first ? new Map([[pickKey(first.path, first.session.id), first]]) : new Map())
    setAnchor(first ? pickKey(first.path, first.session.id) : undefined)
  }
  /**
   * Toggles one session; with `range` (the rows in order, from any folders) it picks everything from
   * the last pick to it. A folder's own list passes bare sessions, which are in `path`.
   */
  const pick = (path: string, session: SessionSummary, range?: ReadonlyArray<SessionSummary | PickedSession>) => {
    const key = pickKey(path, session.id)
    const rows = range?.map(item => 'session' in item ? item : { path, session: item })
    setPicked(current => {
      const next = new Map(current)
      const from = rows && anchor ? rows.findIndex(item => pickKey(item.path, item.session.id) === anchor) : -1
      if (rows && from >= 0) {
        const to = rows.findIndex(item => pickKey(item.path, item.session.id) === key)
        for (const item of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) next.set(pickKey(item.path, item.session.id), item)
      } else if (next.has(key)) next.delete(key)
      else next.set(key, { path, session })
      return next
    })
    setAnchor(key)
  }
  const pickAll = (path: string, sessions: SessionSummary[]) => setPicked(current => {
    const next = new Map(current)
    const all = sessions.every(session => next.has(pickKey(path, session.id)))
    for (const session of sessions) {
      if (all) next.delete(pickKey(path, session.id))
      else next.set(pickKey(path, session.id), { path, session })
    }
    return next
  })
  const deletePicked = () => {
    if (!onDeleteSessions || picked.size === 0 || deleting) return
    const batch = [...picked.values()]
    markDeleting(true)
    void onDeleteSessions(batch).then(deleted => {
      markDeleting(false)
      if (!deleted) return
      stopSelecting()
      for (const path of new Set(batch.map(item => item.path))) if (path !== workspace) load(path)
    }, () => markDeleting(false))
  }
  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deletingRef.current && !event.defaultPrevented) stopSelecting()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selecting])

  // Every project, from every workspace, is pinned above the sessions; archived ones wait behind "more".
  const [showArchived, setShowArchived] = useState(false)
  const pinned = workspaces
    .flatMap(path => listsFor(path).projects.map(project => ({ path, project })))
    .filter(({ project }) => !q || project.name.toLowerCase().includes(q))
    .sort((a, b) => b.project.updatedAt - a.project.updatedAt)
  const selectedPinned = (path: string, id: string) => path === workspace && mode === 'projects' && id === selectedProjectId
  // Anything whose agent waits on you rises into Your turn, above everything else, and leaves its group.
  const waitsOnYou = (project: ProjectRecord) => !project.archived && (project.threads?.waiting ?? 0) > 0
  const yourProjects = pinned.filter(({ project }) => waitsOnYou(project))
  const yourSessions = workspaces
    .flatMap(path => {
      const snippets = snippetsFor(path)
      return listsFor(path).sessions
        .filter(session => session.waiting && (matchesTitle(session, q) || Boolean(snippets?.has(session.id))))
        .map(session => ({
          path,
          session,
          snippet: q && !matchesTitle(session, q) ? snippets?.get(session.id) : undefined,
        }))
    })
    .sort((a, b) => a.session.updatedAt - b.session.updatedAt)
  const yourTurn = yourProjects.length + yourSessions.length
  const archived = pinned.filter(({ path, project }) => project.archived && !selectedPinned(path, project.id))
  const current = pinned.filter(item => !archived.includes(item) && !yourProjects.includes(item))
  const shownPinned = showArchived || q ? [...current, ...archived] : current
  const pinnedOpen = !collapsed.has(PINNED_KEY) || Boolean(q)
  // A few projects, then "N more"; the open project and any that waits on you or failed stay in view.
  const [allPinned, setAllPinned] = useState(false)
  const needsLook = ({ path, project }: { path: string; project: ProjectRecord }) => selectedPinned(path, project.id)
    || Boolean(project.threads && (project.threads.waiting > 0 || project.threads.failed > 0))
  const visiblePinned = allPinned || q ? shownPinned : shownPinned.filter((item, index) => index < VISIBLE_PROJECTS || needsLook(item))
  const hiddenPinned = shownPinned.length - visiblePinned.length
  const reload = (path: string) => { if (path !== workspace) load(path) }

  // Workspaces are ordered by their latest session, newest first; the list order breaks ties.
  const latest = (path: string) => Math.max(0, ...listsFor(path).sessions.map(session => session.updatedAt))
  const ordered = workspaces
    .map((path, index) => ({ path, index, at: latest(path) }))
    .sort((a, b) => b.at - a.at || a.index - b.index)
    .map(item => item.path)

  // Recents: every session from every folder that is not in Your turn, newest first (plain.md, "The frame").
  const [allRecents, setAllRecents] = useState(false)
  const recents = workspaces
    .flatMap(path => {
      const snippets = snippetsFor(path)
      return listsFor(path).sessions
        .filter(session => !session.waiting && (matchesTitle(session, q) || Boolean(snippets?.has(session.id))))
        .map(session => ({ path, session, snippet: q && !matchesTitle(session, q) ? snippets?.get(session.id) : undefined }))
    })
    .sort((a, b) => b.session.updatedAt - a.session.updatedAt)
  const isOpenSession = (path: string, id: string) => path === workspace && mode === 'sessions' && id === selectedId
  // A few rows, then "Show more"; the open session is always in view.
  const openRecent = recents.findIndex(({ path, session }) => isOpenSession(path, session.id))
  const recentLimit = allRecents || q ? recents.length : Math.max(VISIBLE_RECENTS, openRecent + 1)
  const hiddenRecents = recents.length - recentLimit
  const recentsOpen = !collapsed.has(RECENTS_KEY) || Boolean(q)
  const foldersOpen = !collapsed.has(FOLDERS_KEY)
  const recentsLoading = workspace !== undefined && listsFor(workspace).loading && recents.length === 0
  const clickRecent = (event: MouseEvent, path: string, session: SessionSummary) => {
    if (selecting) pick(path, session, event.shiftKey ? recents.slice(0, recentLimit) : undefined)
    // Ctrl or Cmd + click starts a selection with this row, as in a file list.
    else if ((event.ctrlKey || event.metaKey) && onDeleteSessions) startSelecting({ path, session })
    else onSelectSession(path, session.id)
  }

  // Whether the search found anything at all, to say so when it didn't.
  const anyMatch = shownPinned.length > 0 || yourTurn > 0 || workspaces.some(path => {
    const snippets = snippetsFor(path)
    return listsFor(path).sessions.some(session => matchesTitle(session, q) || Boolean(snippets?.has(session.id)))
  })

  // New sessions start in the default folder; a new project starts where you are, and its dialog can move it.
  const newSessionTarget = defaultWorkspace
  const newTarget = workspace ?? defaultWorkspace

  // The list ends on a hard line under the footer: fade it out instead. The top
  // edge keeps its hard cut because the group labels stick to it while scrolling.
  const sessionList = useRef<HTMLDivElement>(null)
  useScrollFade(sessionList, 'bottom')

  // On a phone the sidebar is a sheet from the left: swipe it back to close (lib/swipe.ts).
  const panel = useRef<HTMLElement>(null)
  const sheet = useMediaQuery(SHEET_QUERY)
  useSwipeClose(panel, { direction: 'left', enabled: open && sheet, onClose: onCollapse })
  return (
    <aside ref={panel} className={`sidebar${open ? '' : ' is-closed'}`} aria-label="Workspaces" aria-hidden={!open || undefined} inert={!open}>
      <div className="sidebar-top">
        <div className="brand">
          <span className="brand-mark disc" aria-hidden />
          <span className="brand-name">tnega</span>
        </div>
        <span className="sidebar-top-actions">
          <button type="button" className="text-button" onClick={onCollapse} aria-label="Hide sidebar" title="Hide sidebar (Ctrl+B)">
            Hide
          </button>
        </span>
      </div>

      <nav className="sidebar-nav" aria-label="Start">
        <button type="button" className="nav-row" onClick={() => { if (newTarget) onNewSession(newSessionTarget ?? newTarget) }} disabled={!newTarget} title="New session (Ctrl+Shift+O)">
          <SquarePen size={16} strokeWidth={1.75} aria-hidden />
          <span className="nav-row-label">New session</span>
        </button>
        <label className={`nav-row nav-search${query ? ' has-query' : ''}`}>
          <Search size={16} strokeWidth={1.75} aria-hidden />
          <input
            ref={searchBox}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Escape') return
              event.preventDefault()
              if (query) setQuery('')
              else event.currentTarget.blur()
            }}
            placeholder="Search"
            aria-label="Search sessions and projects"
            title="Search titles and messages"
          />
          {query
            ? <button type="button" className="icon-button tiny" aria-label="Clear search" onClick={() => setQuery('')}><X size={12} /></button>
            : <kbd className="sidebar-search-key" aria-hidden>{MOD}K</kbd>}
        </label>
        {onOpenProjects && (
          <button type="button" className={`nav-row${mode === 'projects' && !selectedProjectId ? ' active' : ''}`} onClick={onOpenProjects}
            aria-current={mode === 'projects' && !selectedProjectId ? 'page' : undefined} title="Every project, and New project">
            <FolderKanban size={16} strokeWidth={1.75} aria-hidden />
            <span className="nav-row-label">Projects</span>
          </button>
        )}
        {host.features.desk && (
          <a className="nav-row" href="#desk" title="Desk: work tnega heard and took on for you">
            <Inbox size={16} strokeWidth={1.75} aria-hidden />
            <span className="nav-row-label">Desk</span>
          </a>
        )}
      </nav>

      <div className="session-list workspace-tree scroll-fade" ref={sessionList}>
        {yourTurn > 0 && (
          <section className="sidebar-section your-turn" aria-label="Your turn">
            <h2 className="sidebar-group-head">Your turn <span className="count">{yourTurn}</span></h2>
            {yourProjects.map(({ path, project }) => (
              <ProjectRow
                key={`${path}\0${project.id}`}
                project={project}
                path={path}
                active={selectedPinned(path, project.id)}
                waited={waitedFor(project.updatedAt)}
                onSelect={() => onSelectProject(path, project.id)}
                onArchive={() => void onArchiveProject(path, project).then(changed => { if (changed) reload(path) })}
                onDelete={() => void onDeleteProject(path, project).then(deleted => { if (deleted) reload(path) })}
              />
            ))}
            {yourSessions.map(({ path, session, snippet }) => (
              <SessionRow
                key={`${path}\0${session.id}`}
                session={session}
                path={path}
                active={isOpenSession(path, session.id)}
                query={q}
                snippet={snippet}
                waited={waitedFor(session.updatedAt)}
                onClick={() => onSelectSession(path, session.id)}
                onFork={() => onForkSession(path, session.id)}
                onDelete={() => void onDeleteSession(path, session).then(deleted => { if (deleted && path !== workspace) load(path) })}
              />
            ))}
          </section>
        )}
        {shownPinned.length > 0 && (
          <section className={`sidebar-section${pinnedOpen ? ' open' : ''}`} aria-label="Pinned">
            <SectionHead label="Pinned" open={pinnedOpen} onToggle={() => toggle(PINNED_KEY)} />
            {pinnedOpen && visiblePinned.map(({ path, project }) => (
              <ProjectRow
                key={`${path}\0${project.id}`}
                project={project}
                path={path}
                active={selectedPinned(path, project.id)}
                onSelect={() => onSelectProject(path, project.id)}
                onArchive={() => void onArchiveProject(path, project).then(changed => { if (changed) reload(path) })}
                onDelete={() => void onDeleteProject(path, project).then(deleted => { if (deleted) reload(path) })}
              />
            ))}
            {pinnedOpen && hiddenPinned > 0 && (
              <button type="button" className="workspace-more" onClick={() => setAllPinned(true)}>{hiddenPinned} more</button>
            )}
            {pinnedOpen && allPinned && !q && shownPinned.length > VISIBLE_PROJECTS && (
              <button type="button" className="workspace-more" onClick={() => setAllPinned(false)}>Show less</button>
            )}
            {pinnedOpen && archived.length > 0 && !q && (
              <button type="button" className="workspace-more" onClick={() => setShowArchived(show => !show)}>
                {showArchived ? 'Hide archived' : `${archived.length} archived`}
              </button>
            )}
          </section>
        )}
        {/* Folders step aside while searching: Recents holds every match. */}
        {!q && (
          <section className={`sidebar-section sidebar-folders${foldersOpen ? ' open' : ''}`} aria-label="Folders">
            <SectionHead label="Folders" open={foldersOpen} onToggle={() => toggle(FOLDERS_KEY)} />
            {foldersOpen && (<>
            {workspaces.length === 0 && <p className="sidebar-empty">Open a folder to start working in it.</p>}
            {ordered.map(path => (
              <WorkspaceGroup
                key={path}
                path={path}
                label={path === defaultWorkspace ? 'No folder' : undefined}
                server={sourceOf(sources, path)}
                removable={path !== defaultWorkspace && !sourceOf(sources, path)}
                current={path === workspace}
                open={opened.has(path)}
                lists={listsFor(path)}
                query={q}
                snippets={snippetsFor(path)}
                selecting={selecting}
                isPicked={id => picked.has(pickKey(path, id))}
                onPick={(session, range) => pick(path, session, range)}
                onPickAll={sessions => pickAll(path, sessions)}
                onStartSelecting={onDeleteSessions ? session => startSelecting(session ? { path, session } : undefined) : undefined}
                selectedSession={path === workspace && mode === 'sessions' ? selectedId : undefined}
                onToggle={() => toggleFolder(path)}
                onSelectSession={id => onSelectSession(path, id)}
                onNewSession={() => onNewSession(path)}
                onNewProject={() => onNewProject(path)}
                onFork={id => onForkSession(path, id)}
                onDelete={session => void onDeleteSession(path, session).then(deleted => {
                  if (deleted && path !== workspace) load(path)
                })}
                onRemove={() => onRemoveWorkspace(path)}
              />
            ))}
            {sources.filter(source => source.workspaces.length === 0 && source.state !== 'ready').map(source => (
              <div key={source.server.id} className="server-note" title={source.error ?? source.server.url}>
                <span className="server-note-name">{source.server.label}</span>
                <span className="server-note-state">{stateText(source.state)}</span>
                {source.state === 'signed-out' && onOpenServers && (
                  <button type="button" className="button ghost small" aria-label={`Sign in to ${source.server.label}`} onClick={onOpenServers}>Sign in</button>
                )}
              </div>
            ))}
            <button type="button" className="workspace-more folder-add" onClick={onAddWorkspace}>Open a folder…</button>
            </>)}
          </section>
        )}
        {(recents.length > 0 || recentsLoading || (!q && workspaces.length > 0)) && (
          <section className={`sidebar-section sidebar-recents${recentsOpen ? ' open' : ''}`} aria-label="Recents">
            <SectionHead label={q ? 'Sessions' : 'Recents'} open={recentsOpen} onToggle={q ? undefined : () => toggle(RECENTS_KEY)} />
            {recentsOpen && recentsLoading && <div className="session-skeleton"><i /><i /></div>}
            {recentsOpen && !recentsLoading && !q && recents.length === 0 && <p className="sidebar-empty">No sessions yet.</p>}
            {recentsOpen && recents.slice(0, recentLimit).map(({ path, session, snippet }) => {
              const pickedRow = selecting && picked.has(pickKey(path, session.id))
              return (
                <SessionRow
                  key={`${path}\0${session.id}`}
                  session={session}
                  path={path}
                  active={isOpenSession(path, session.id)}
                  selecting={selecting}
                  picked={pickedRow}
                  query={q}
                  snippet={snippet}
                  onClick={event => clickRecent(event, path, session)}
                  onFork={() => onForkSession(path, session.id)}
                  onStartSelecting={onDeleteSessions ? () => startSelecting({ path, session }) : undefined}
                  onDelete={() => void onDeleteSession(path, session).then(deleted => { if (deleted && path !== workspace) load(path) })}
                />
              )
            })}
            {recentsOpen && hiddenRecents > 0 && (
              <button type="button" className="workspace-more" onClick={() => setAllRecents(true)}>Show more</button>
            )}
            {recentsOpen && allRecents && !q && recents.length > VISIBLE_RECENTS && (
              <button type="button" className="workspace-more" onClick={() => setAllRecents(false)}>Show less</button>
            )}
          </section>
        )}
        {q && searchingMessages && <p className="sidebar-empty" role="status">Searching messages…</p>}
        {q && !searchingMessages && !anyMatch && <p className="sidebar-empty" role="status">Nothing matches “{query.trim()}”.</p>}
      </div>

      {selecting && (
        <div className="sidebar-select-bar" role="toolbar" aria-label="Selected sessions">
          <span className="sidebar-select-count" aria-live="polite">{picked.size === 0 ? 'Select sessions' : `${picked.size} selected`}</span>
          <button type="button" className="button ghost small" onClick={stopSelecting}>Cancel</button>
          <button type="button" className="button danger small" onClick={deletePicked} disabled={picked.size === 0 || deleting}>
            Delete
          </button>
        </div>
      )}

      <div className="sidebar-footer">
        <button type="button" className="text-button sidebar-settings" onClick={onOpenSettings}>
          Settings
        </button>
        <UpdateButton updates={updates} />
        <ThemeSwitch value={theme} onChange={onThemeChange} />
      </div>
    </aside>
  )
}

/**
 * A section's label, as in Claude's sidebar: the word, then a chevron that points down while the
 * section is open and right while it is folded. Without `onToggle` it is a plain label.
 */
function SectionHead({ label, open, onToggle }: { label: string; open: boolean; onToggle?: (() => void) | undefined }) {
  if (!onToggle) return <h2 className="sidebar-group-head">{label}</h2>
  return (
    <h2 className="sidebar-group-head">
      <button type="button" className="section-toggle" onClick={onToggle} aria-expanded={open}>
        <span>{label}</span>
        {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
      </button>
    </h2>
  )
}

const matchesTitle = (session: SessionSummary, query: string) => !query || (session.title || 'untitled').toLowerCase().includes(query)

/** Wraps each occurrence of `query` in a highlight; the text is shown as is otherwise. */
function highlight(text: string, query: string): ReactNode {
  if (!query) return text
  const lower = text.toLowerCase()
  const parts: ReactNode[] = []
  let from = 0
  for (let at = lower.indexOf(query); at >= 0; at = lower.indexOf(query, at + query.length)) {
    parts.push(text.slice(from, at), <mark key={at} className="search-mark">{text.slice(at, at + query.length)}</mark>)
    from = at + query.length
  }
  parts.push(text.slice(from))
  return parts.map((part, index) => <Fragment key={index}>{part}</Fragment>)
}

/**
 * A session row (umbrella/sidebar.md): 36 tall, the pen mark (16) and the title, nothing else; the
 * menu appears on hover or focus. In the Your turn group it also says how long it has waited.
 */
function SessionRow({
  session,
  path,
  active,
  selecting = false,
  picked = false,
  query = '',
  snippet,
  waited,
  onClick,
  onFork,
  onStartSelecting,
  onDelete,
}: {
  session: SessionSummary
  path: string
  active: boolean
  selecting?: boolean
  picked?: boolean
  query?: string
  snippet?: string | undefined
  /** How long it has waited on you, for the Your turn group. */
  waited?: string | undefined
  onClick: (event: MouseEvent) => void
  onFork: () => void
  onStartSelecting?: (() => void) | undefined
  onDelete: () => void
}) {
  const title = session.title || 'Untitled session'
  const open = active && !selecting
  return (
    <div className={`session-item${open ? ' active' : ''}${picked ? ' picked' : ''}${snippet ? ' has-snippet' : ''}${session.waiting ? ' yours' : ''}`}>
      <button
        type="button"
        className="session-button"
        onClick={onClick}
        {...(selecting
          ? { role: 'checkbox', 'aria-checked': picked }
          : { 'aria-current': active ? 'page' as const : undefined })}
        aria-label={[title, selecting ? undefined : STATUS_WORD[sessionStatus(session)]].filter(Boolean).join(', ')}
        title={`${title}\n${session.parentSessionId ? 'Forked · ' : ''}${relativeTime(session.updatedAt)}`}
      >
        <span className="session-title">
          {selecting && (
            <span className="session-mark">
              <span className={`session-check${picked ? ' on' : ''}`} aria-hidden>{picked && <Check size={10} strokeWidth={2.5} />}</span>
            </span>
          )}
          <span>{highlight(title, query)}</span>
        </span>
        {!selecting && <StatusWord kind={sessionStatus(session)} title={waited ? `Waiting on you for ${waited}` : undefined} />}
        {snippet && <span className="session-snippet">{highlight(snippet, query)}</span>}
      </button>
      {!selecting && (
        <Menu
          label="Session options"
          align="end"
          className="icon-button tiny session-more"
          trigger={<MoreHorizontal size={12} />}
          items={[
            { key: 'fork', label: 'Fork', onSelect: onFork },
            { key: 'copy-link', label: 'Copy link', onSelect: () => copyToClipboard(sessionLink(path, session.id)) },
            { key: 'copy-id', label: 'Copy ID', onSelect: () => copyToClipboard(session.id) },
            ...(onStartSelecting ? [{ key: 'select', label: 'Select', onSelect: onStartSelecting }] : []),
            'separator' as const,
            { key: 'delete', label: 'Delete', danger: true, onSelect: onDelete },
          ]}
        />
      )}
    </div>
  )
}

/** "2h ago" → "2h": in the Your turn group the time is how long it has waited. */
const waitedFor = (at: number) => relativeTime(at).replace(/ ago$/, '')

function WorkspaceGroup({
  path,
  label,
  server,
  removable,
  current,
  open,
  lists,
  query,
  snippets,
  selectedSession,
  selecting,
  isPicked,
  onPick,
  onPickAll,
  onStartSelecting,
  onToggle,
  onSelectSession,
  onNewSession,
  onNewProject,
  onFork,
  onDelete,
  onRemove,
}: {
  path: string
  /** Shown instead of the folder name. */
  label: string | undefined
  /** The linked server this workspace is on; absent on this computer. */
  server?: ServerSource | undefined
  removable: boolean
  current: boolean
  open: boolean
  lists: WorkspaceLists
  query: string
  /** Sessions whose messages match the search, with the matching line. */
  snippets: Map<string, string> | undefined
  selectedSession: string | undefined
  selecting: boolean
  isPicked: (id: string) => boolean
  onPick: (session: SessionSummary, range?: SessionSummary[]) => void
  onPickAll: (sessions: SessionSummary[]) => void
  /** Absent when sessions can't be deleted in a batch. */
  onStartSelecting: ((session?: SessionSummary) => void) | undefined
  onToggle: () => void
  onSelectSession: (id: string) => void
  onNewSession: () => void
  onNewProject: () => void
  onFork: (id: string) => void
  onDelete: (session: SessionSummary) => void
  onRemove: () => void
}) {
  const [showAll, setShowAll] = useState(false)
  const folder = label ?? folderName(path)
  const state = server ? stateText(server.state) : undefined
  // A server's group says where it is, in words; the name stays the folder.
  const name = server ? `${folder} on ${server.server.label}` : folder
  const sessions = useMemo(() => lists.sessions
    .filter(session => !session.waiting)
    .filter(session => matchesTitle(session, query) || Boolean(snippets?.has(session.id)))
    .sort((a, b) => b.updatedAt - a.updatedAt), [lists.sessions, query, snippets])
  // Keep the open session visible even when it is older than the first few.
  const selectedIndex = selectedSession ? sessions.findIndex(session => session.id === selectedSession) : -1
  const limit = showAll || query ? sessions.length : Math.max(VISIBLE_SESSIONS, selectedIndex + 1)
  const hidden = Math.max(0, sessions.length - limit)
  if (query && sessions.length === 0) return null
  const allPicked = sessions.length > 0 && sessions.every(session => isPicked(session.id))

  const clickRow = (event: MouseEvent, session: SessionSummary) => {
    if (selecting) onPick(session, event.shiftKey ? sessions.slice(0, limit) : undefined)
    // Ctrl or Cmd + click starts a selection with this row, as in a file list.
    else if ((event.ctrlKey || event.metaKey) && onStartSelecting) onStartSelecting(session)
    else onSelectSession(session.id)
  }

  return (
    <section className={`workspace-group${open ? ' open' : ''}${current ? ' current' : ''}`}>
      <div className="workspace-head">
        <button
          type="button"
          className="workspace-toggle"
          onClick={onToggle}
          aria-expanded={open}
          title={server ? `${server.server.label}: ${path.slice(path.indexOf(':') + 1)}${server.error ? ` (${server.error})` : ''}` : path}
          {...(server ? { 'aria-label': state ? `${name}, ${state}` : name } : {})}
        >
          <ChevronRight size={12} className="workspace-chevron" aria-hidden />
          <span className="workspace-name">{folder}</span>
          {server && <span className="workspace-source">{server.server.label}{state ? ` · ${state}` : ''}</span>}
        </button>
        {selecting
          ? sessions.length > 0 && (
            <button type="button" className="workspace-pick-all" onClick={() => onPickAll(sessions)}>
              {allPicked ? 'Clear' : 'Select all'}
            </button>
          )
          : (
            <span className="workspace-actions">
              <button type="button" className="text-button tiny" onClick={onNewSession} aria-label={`New session in ${name}`} title="New session in this folder">
                New
              </button>
              <Menu
                label={`${name} options`}
                align="end"
                className="icon-button tiny"
                trigger={<MoreHorizontal size={12} />}
                items={[
                  { key: 'session', label: 'New session', onSelect: onNewSession },
                  { key: 'project', label: 'New project', onSelect: onNewProject },
                  ...(onStartSelecting && lists.sessions.length > 0
                    ? ['separator' as const, { key: 'select', label: 'Select sessions', onSelect: () => onStartSelecting() }]
                    : []),
                  ...(removable ? ['separator' as const, { key: 'remove', label: 'Remove from list', onSelect: onRemove }] : []),
                ]}
              />
            </span>
          )}
      </div>

      {open && (
        <div className="workspace-items">
          {lists.loading && sessions.length === 0 && (
            <div className="session-skeleton"><i /><i /></div>
          )}
          {!lists.loading && !query && lists.sessions.length === 0 && (
            <p className="sidebar-empty">
              {server?.state === 'away' ? `Can't reach ${server.server.label} right now.`
                : server?.state === 'signed-out' ? `Sign in to ${server.server.label} in Settings → Servers to see these sessions.`
                : 'No sessions yet.'}
            </p>
          )}
          {sessions.slice(0, limit).map(session => {
            const picked = selecting && isPicked(session.id)
            // A row found by what was said in it shows that line; a title match needs nothing more.
            const snippet = query && !matchesTitle(session, query) ? snippets?.get(session.id) : undefined
            return (
              <SessionRow
                key={session.id}
                session={session}
                path={path}
                active={session.id === selectedSession}
                selecting={selecting}
                picked={picked}
                query={query}
                snippet={snippet}
                onClick={event => clickRow(event, session)}
                onFork={() => onFork(session.id)}
                onStartSelecting={onStartSelecting ? () => onStartSelecting(session) : undefined}
                onDelete={() => onDelete(session)}
              />
            )
          })}
          {hidden > 0 && (
            <button type="button" className="workspace-more" onClick={() => setShowAll(true)}>{hidden} more</button>
          )}
          {showAll && !query && sessions.length > VISIBLE_SESSIONS && (
            <button type="button" className="workspace-more" onClick={() => setShowAll(false)}>Show less</button>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * A project: its name, then what needs a look (the status word) and where its
 * pull requests stand. The menu archives or deletes it.
 */
function ProjectRow({
  project,
  path,
  active,
  waited,
  onSelect,
  onArchive,
  onDelete,
}: {
  project: ProjectRecord
  path: string
  active: boolean
  /** How long it has waited on you, for the Your turn group. */
  waited?: string | undefined
  onSelect: () => void
  onArchive: () => void
  onDelete: () => void
}) {
  const light = projectLight(project.threads)
  return (
    <div className={`session-item project-item${active ? ' active' : ''}${project.archived ? ' archived' : ''}${waited ? ' yours' : ''}`}>
      <button
        type="button"
        className="session-button"
        onClick={onSelect}
        aria-current={active ? 'page' : undefined}
        aria-label={[project.name, light ? STATUS_WORD[TONE_STATUS[light.tone]] : undefined].filter(Boolean).join(', ')}
        title={[project.name, project.goal, `${folderName(path)} · ${relativeTime(project.updatedAt)}`].filter(Boolean).join('\n')}
      >
        <span className="session-title">
          <span>{project.name}</span>
        </span>
        {light && <StatusWord kind={TONE_STATUS[light.tone]} title={waited ? `${light.label} for ${waited}` : light.label} />}
        {Boolean(project.pullRequests?.length) && (
          <span className="project-marks">
            <PullRequestMark pullRequests={project.pullRequests} />
          </span>
        )}
      </button>
      <Menu
        label={`${project.name} options`}
        align="end"
        className="icon-button tiny session-more"
        trigger={<MoreHorizontal size={12} />}
        items={[
          project.archived
            ? { key: 'restore', label: 'Restore', onSelect: onArchive }
            : { key: 'archive', label: 'Archive', onSelect: onArchive },
          'separator' as const,
          { key: 'delete', label: 'Delete', danger: true, onSelect: onDelete },
        ]}
      />
    </div>
  )
}

/**
 * A session's status word says what needs you: "Your turn" while its approval card waits,
 * "Working" while a run goes, and nothing otherwise. Only this browser knows about a run it
 * started, so the server reports both states.
 */
function sessionStatus(session: SessionSummary): StatusKind {
  if (session.waiting) return 'you'
  if (session.running) return 'working'
  return 'idle'
}

/**
 * Light or dark, as a two-way pill of words (plain.md). "System" lives in Settings › Appearance;
 * while it is chosen, the segment for the look the system gives is the one marked.
 */
function ThemeSwitch({ value, onChange }: { value: ThemePreference; onChange: (value: ThemePreference) => void }) {
  const effective = value === 'system' ? systemTheme() : value
  const options: Array<{ value: 'light' | 'dark'; label: string }> = [
    { value: 'light', label: 'Light' },
    { value: 'dark', label: 'Dark' },
  ]
  return (
    <div className="segmented sidebar-theme" role="radiogroup" aria-label="Theme">
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={effective === option.value}
          title={value === 'system' && effective === option.value ? `${option.label} (following the system)` : option.label}
          className={effective === option.value ? 'active' : undefined}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function systemTheme(): 'light' | 'dark' {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}
