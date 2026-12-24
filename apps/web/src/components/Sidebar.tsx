import { Check, ChevronDown, ChevronRight, FileText, MoreHorizontal, PanelLeft, Plus, Search, SlidersHorizontal } from 'lucide-react'
import { memo, useEffect, useRef, useState, type MouseEvent } from 'react'
import { sessionLink } from '@tnega/client/session-link'
import { copyToClipboard, folderName, useScrollFade } from '../lib/hooks'
import { useMediaQuery } from '../lib/panels'
import type { WorkspaceLists } from '../lib/work-lists'
import type { ProjectRecord } from '../lib/project-types'
import { useSwipeClose } from '../lib/swipe'
import type { DesktopUpdates } from '../lib/desktop-updates'
import { stateText, type ServerSource } from '../lib/servers'
import type { AgentType, SessionSummary } from '../lib/types'
import { allWork, chatAsks, sessionKind, sessionSignal, SIGNAL_WORD, threadItem, type WorkItem } from '../lib/work-items'
import { Menu, SHEET_QUERY } from './Menu'
import { Signal } from './Signal'
import { UpdateButton } from './UpdateButton'

const MOD = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'

/** The kinds of work, as the switch at the top names them (docs/design/app.md, "Sidebar"). */
export const KINDS: ReadonlyArray<{ value: AgentType; label: string; section: string }> = [
  { value: 'coding', label: 'Code', section: 'Tasks' },
  { value: 'work', label: 'Docs', section: 'Docs' },
  { value: 'general', label: 'Chat', section: 'Chats' },
]

/** Threads under an open project, and loose tasks, before "N more". */
const VISIBLE_THREADS = 8
const VISIBLE_TASKS = 12
/** Projects the person opened or closed: `{ [path\0id]: open }`. Unset ones are open while they need you or are on screen. */
const PROJECTS_KEY = 'tnega.sidebar.projects'

/** A session picked for a batch action, with the workspace it lives in. */
export interface PickedSession {
  path: string
  session: SessionSummary
}

/** What the main view shows, so the sidebar can mark its row. */
export type SidebarView =
  | { kind: 'home' }
  | { kind: 'artifacts' }
  | { kind: 'session'; path: string; id: string }
  | { kind: 'project'; path: string; id: string; threadId?: string | undefined }

const projectKey = (path: string, id: string) => `${path}\0${id}`
const pickKey = projectKey

function readOpenProjects(): Record<string, boolean> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(PROJECTS_KEY) ?? '{}')
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
    return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
  } catch {
    return {}
  }
}

/**
 * The one sidebar (docs/design/app.md, "Sidebar"): the Code / Docs / Chat switch, New task, Home
 * (with how many things need you), then every project as a group you can fold, its Chat first and
 * its threads on a rail under it, several open at once; then the loose tasks of the chosen kind
 * from every folder. Settings sits at the foot. There is no separate project page and no folder
 * tree: a task's folder is picked where it starts.
 *
 * Rows are one line (a title and one signal); a second grey line appears only when the row needs
 * you. Their menus show on hover or focus. The lists of every folder come from the app.
 */
export interface SidebarProps {
  /** Every folder's sessions and projects (lib/work-lists.ts). */
  lists: readonly WorkspaceLists[]
  /** The workspace in use, whose lists may still be loading. */
  workspace: string | undefined
  kind: AgentType
  onKindChange: (kind: AgentType) => void
  view: SidebarView
  onHome: () => void
  /** The Artifacts page: everything tasks made, across folders. */
  onArtifacts?: () => void
  onNewTask: () => void
  /** Opens the search window. */
  onSearch: () => void
  onSelectSession: (workspace: string, id: string) => void
  /** Opens a project's Chat, or one of its threads. */
  onSelectProject: (workspace: string, id: string, threadId?: string) => void
  onNewProject: () => void
  onForkSession: (workspace: string, id: string) => void
  /** Resolves true when the session was deleted. */
  onDeleteSession: (workspace: string, session: SessionSummary) => Promise<boolean>
  /** Asks first; resolves true when any of them was deleted. */
  onDeleteSessions?: (sessions: PickedSession[]) => Promise<boolean>
  /** Resolves true when the project changed. */
  onArchiveProject: (workspace: string, project: ProjectRecord) => Promise<boolean>
  /** Asks first; resolves true when the project was deleted. */
  onDeleteProject: (workspace: string, project: ProjectRecord) => Promise<boolean>
  /** Reloads every list; called when the sidebar opens. */
  onRefresh?: (() => void) | undefined
  onOpenSettings: () => void
  onPrefetchSettings?: (() => void) | undefined
  onCollapse: () => void
  /** Desktop self-update; absent in the browser. */
  updates?: DesktopUpdates | undefined
  /** False while folded away. The app keeps the sidebar mounted so folding it is a slide, not a rebuild. */
  open?: boolean
  /** Linked servers; their workspaces are in `workspaces` (`@id:/path`). */
  sources?: readonly ServerSource[]
  /** Where to sign in to a linked server: Settings → Servers. */
  onOpenServers?: () => void
}

export const Sidebar = memo(function Sidebar({
  lists,
  workspace,
  kind,
  onKindChange,
  view,
  onHome,
  onArtifacts,
  onNewTask,
  onSearch,
  onSelectSession,
  onSelectProject,
  onNewProject,
  onForkSession,
  onDeleteSession,
  onDeleteSessions,
  onArchiveProject,
  onDeleteProject,
  onRefresh,
  onOpenSettings,
  onPrefetchSettings,
  onCollapse,
  updates,
  open = true,
  sources = [],
  onOpenServers,
}: SidebarProps) {
  const [openProjects, setOpenProjects] = useState(readOpenProjects)
  const workspaces = lists.map(entry => entry.path)
  const listsFor = (path: string): WorkspaceLists => lists.find(entry => entry.path === path) ?? { path, sessions: [], projects: [], loading: false }
  // Opening the sidebar refreshes every list, so work started elsewhere shows up.
  const isOpen = useRef(open)
  useEffect(() => {
    if (open && !isOpen.current) onRefresh?.()
    isOpen.current = open
  }, [open, onRefresh])

  // --- projects --------------------------------------------------------------
  const [showArchived, setShowArchived] = useState(false)
  const allProjects = workspaces
    .flatMap(path => listsFor(path).projects.map(project => ({ path, project })))
    .sort((a, b) => b.project.updatedAt - a.project.updatedAt)
  const isViewedProject = (path: string, id: string) => view.kind === 'project' && view.path === path && view.id === id
  const archived = allProjects.filter(({ path, project }) => project.archived && !isViewedProject(path, project.id))
  const shownProjects = allProjects.filter(item => showArchived || !archived.includes(item))
  const projectOpen = (path: string, project: ProjectRecord) => {
    const stored = openProjects[projectKey(path, project.id)]
    if (stored !== undefined) return stored
    return isViewedProject(path, project.id) || chatAsks(project) > 0
      || (project.threadList ?? []).some(thread => threadItem(path, project, thread).signal === 'you')
  }
  const toggleProject = (path: string, project: ProjectRecord) => setOpenProjects(current => {
    const next = { ...current, [projectKey(path, project.id)]: !projectOpen(path, project) }
    try {
      localStorage.setItem(PROJECTS_KEY, JSON.stringify(next))
    } catch { /* storage is optional */ }
    return next
  })

  // --- loose tasks -------------------------------------------------------------
  const tasks = workspaces
    .flatMap(path => listsFor(path).sessions.filter(session => sessionKind(session) === kind).map(session => ({ path, session })))
    .sort((a, b) => b.session.updatedAt - a.session.updatedAt)
  const isViewedSession = (path: string, id: string) => view.kind === 'session' && view.path === path && view.id === id
  const [allTasks, setAllTasks] = useState(false)
  // A few rows, then "N more"; the open task and any that needs you stay in view.
  const visibleTasks = allTasks ? tasks : tasks.filter(({ path, session }, index) =>
    index < VISIBLE_TASKS || isViewedSession(path, session.id) || session.waiting)
  const hiddenTasks = tasks.length - visibleTasks.length
  const tasksLoading = workspace !== undefined && listsFor(workspace).loading && tasks.length === 0
  const section = KINDS.find(option => option.value === kind)?.section ?? 'Tasks'

  // Home counts everything that waits on you, in every kind and project.
  const needsYou = allWork(lists).filter(item => item.signal === 'you').length

  // --- picking tasks for a batch delete -----------------------------------------
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<Map<string, PickedSession>>(() => new Map())
  const [deleting, setDeleting] = useState(false)
  const deletingRef = useRef(false)
  const stopSelecting = () => {
    setSelecting(false)
    setPicked(new Map())
  }
  const startSelecting = (first?: PickedSession) => {
    setSelecting(true)
    setPicked(first ? new Map([[pickKey(first.path, first.session.id), first]]) : new Map())
  }
  const pick = (path: string, session: SessionSummary) => setPicked(current => {
    const next = new Map(current)
    const key = pickKey(path, session.id)
    if (next.has(key)) next.delete(key)
    else next.set(key, { path, session })
    return next
  })
  const deletePicked = () => {
    if (!onDeleteSessions || picked.size === 0 || deleting) return
    const batch = [...picked.values()]
    deletingRef.current = true
    setDeleting(true)
    const done = () => { deletingRef.current = false; setDeleting(false) }
    void onDeleteSessions(batch).then(deleted => {
      done()
      if (!deleted) return
      stopSelecting()
      onRefresh?.()
    }, done)
  }
  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deletingRef.current && !event.defaultPrevented) stopSelecting()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selecting])
  const clickTask = (event: MouseEvent, path: string, session: SessionSummary) => {
    if (selecting) pick(path, session)
    // Ctrl or Cmd + click starts a selection with this row, as in a file list.
    else if ((event.ctrlKey || event.metaKey) && onDeleteSessions) startSelecting({ path, session })
    else onSelectSession(path, session.id)
  }

  const list = useRef<HTMLDivElement>(null)
  useScrollFade(list, 'bottom')
  const panel = useRef<HTMLElement>(null)
  const sheet = useMediaQuery(SHEET_QUERY)
  useSwipeClose(panel, { direction: 'left', enabled: open && sheet, onClose: onCollapse })
  const offline = sources.filter(source => source.state !== 'ready')

  return (
    <aside ref={panel} className={`sidebar${open ? '' : ' is-closed'}`} aria-label="Sidebar" aria-hidden={!open || undefined} inert={!open}>
      <div className="sidebar-top side-top">
        <button type="button" className="icon-button" onClick={onCollapse} aria-label="Hide sidebar" title={`Hide sidebar (${MOD}B)`}>
          <PanelLeft size={16} strokeWidth={1.75} aria-hidden />
        </button>
        <button type="button" className="icon-button" onClick={onSearch} aria-label="Search" title={`Search (${MOD}K)`}>
          <Search size={16} strokeWidth={1.75} aria-hidden />
        </button>
      </div>

      <div className="side-kinds" role="radiogroup" aria-label="Kind of work">
        {KINDS.map(option => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={kind === option.value}
            className={kind === option.value ? 'on' : undefined}
            onClick={() => onKindChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>

      <button type="button" className="side-new" onClick={onNewTask} aria-label="New task" title={`New task (${MOD}Shift+O)`}>
        <Plus size={14} strokeWidth={1.75} aria-hidden />
        <span>New task</span>
      </button>

      <nav className="side-nav" aria-label="Start">
        <button
          type="button"
          className={`side-row${view.kind === 'home' ? ' on' : ''}`}
          onClick={onHome}
          aria-current={view.kind === 'home' ? 'page' : undefined}
          aria-label={needsYou > 0 ? `Home, ${needsYou} need you` : 'Home'}
        >
          <Check size={14} strokeWidth={1.75} aria-hidden />
          <span className="side-row-title">Home</span>
          {needsYou > 0 && <span className="side-count attention">{needsYou}</span>}
        </button>
        {onArtifacts && (
          <button
            type="button"
            className={`side-row${view.kind === 'artifacts' ? ' on' : ''}`}
            onClick={onArtifacts}
            aria-current={view.kind === 'artifacts' ? 'page' : undefined}
          >
            <FileText size={14} strokeWidth={1.75} aria-hidden />
            <span className="side-row-title">Artifacts</span>
          </button>
        )}
      </nav>

      <div className="side-list scroll-fade" ref={list}>
        <section className="side-section" aria-label="Projects">
          <h2 className="side-label">
            <span>Projects</span>
            <button type="button" className="side-label-action" onClick={onNewProject} aria-label="New project" title="New project">
              <Plus size={14} strokeWidth={1.75} aria-hidden />
            </button>
          </h2>
          {allProjects.length === 0 && <p className="side-empty">A project keeps a chat and its threads together.</p>}
          {shownProjects.map(({ path, project }) => (
            <ProjectGroup
              key={projectKey(path, project.id)}
              path={path}
              project={project}
              open={projectOpen(path, project)}
              view={isViewedProject(path, project.id) && view.kind === 'project' ? view : undefined}
              onToggle={() => toggleProject(path, project)}
              onSelect={threadId => onSelectProject(path, project.id, threadId)}
              onArchive={() => void onArchiveProject(path, project).then(changed => { if (changed) onRefresh?.() })}
              onDelete={() => void onDeleteProject(path, project).then(deleted => { if (deleted) onRefresh?.() })}
            />
          ))}
          {archived.length > 0 && (
            <button type="button" className="side-more" onClick={() => setShowArchived(show => !show)}>
              {showArchived ? 'Hide archived' : `${archived.length} archived`}
            </button>
          )}
        </section>

        <section className="side-section" aria-label={section}>
          <h2 className="side-label"><span>{section}</span></h2>
          {tasksLoading && <div className="session-skeleton"><i /><i /></div>}
          {!tasksLoading && tasks.length === 0 && <p className="side-empty">Nothing here yet.</p>}
          {visibleTasks.map(({ path, session }) => (
            <TaskRow
              key={pickKey(path, session.id)}
              path={path}
              session={session}
              folder={workspaces.length > 1 ? folderName(path) : undefined}
              active={isViewedSession(path, session.id)}
              selecting={selecting}
              picked={picked.has(pickKey(path, session.id))}
              onClick={event => clickTask(event, path, session)}
              onFork={() => onForkSession(path, session.id)}
              onStartSelecting={onDeleteSessions ? () => startSelecting({ path, session }) : undefined}
              onDelete={() => void onDeleteSession(path, session).then(deleted => { if (deleted) onRefresh?.() })}
            />
          ))}
          {hiddenTasks > 0 && <button type="button" className="side-more" onClick={() => setAllTasks(true)}>{hiddenTasks} more</button>}
          {allTasks && tasks.length > VISIBLE_TASKS && <button type="button" className="side-more" onClick={() => setAllTasks(false)}>Show less</button>}
          {offline.map(source => (
            <div key={source.server.id} className="side-server" title={source.error ?? source.server.url}>
              <span>{source.server.label} · {stateText(source.state)}</span>
              {source.state === 'signed-out' && onOpenServers && (
                <button type="button" className="text-button tiny" aria-label={`Sign in to ${source.server.label}`} onClick={onOpenServers}>Sign in</button>
              )}
            </div>
          ))}
        </section>
      </div>

      {selecting && (
        <div className="sidebar-select-bar" role="toolbar" aria-label="Selected tasks">
          <span className="sidebar-select-count" aria-live="polite">{picked.size === 0 ? 'Select tasks' : `${picked.size} selected`}</span>
          <button type="button" className="button ghost small" onClick={stopSelecting}>Cancel</button>
          <button type="button" className="button danger small" onClick={deletePicked} disabled={picked.size === 0 || deleting}>Delete</button>
        </div>
      )}

      <div className="side-foot">
        <button type="button" className="side-row" onClick={onOpenSettings} onPointerEnter={onPrefetchSettings} onFocus={onPrefetchSettings} aria-label="Settings">
          <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden />
          <span className="side-row-title">Settings</span>
        </button>
        <UpdateButton updates={updates} />
      </div>
    </aside>
  )
})

/**
 * A project as a group: its name with a chevron, then (open) its Chat and its threads on a rail.
 * Folded, it keeps one signal: a rust dot if any thread needs you, else a grey dot and how many work.
 */
function ProjectGroup({
  path,
  project,
  open,
  view,
  onToggle,
  onSelect,
  onArchive,
  onDelete,
}: {
  path: string
  project: ProjectRecord
  open: boolean
  /** The project's part on screen, if any. */
  view: { threadId?: string | undefined } | undefined
  onToggle: () => void
  onSelect: (threadId?: string) => void
  onArchive: () => void
  onDelete: () => void
}) {
  const [showAll, setShowAll] = useState(false)
  const threads = (project.threadList ?? []).filter(thread => thread.state !== 'resolved').map(thread => threadItem(path, project, thread))
  const visible = showAll ? threads : threads.filter((item, index) => index < VISIBLE_THREADS || item.signal === 'you' || item.threadId === view?.threadId)
  const hidden = threads.length - visible.length
  const asks = chatAsks(project)
  const waiting = threads.filter(item => item.signal === 'you').length + asks
  const working = threads.filter(item => item.signal === 'working').length
  const folded = waiting > 0 ? { signal: 'you' as const, count: waiting } : working > 0 ? { signal: 'working' as const, count: working } : undefined
  const name = project.archived ? `${project.name} (archived)` : project.name
  return (
    <div className={`side-project${open ? ' open' : ''}`}>
      <div className="side-item">
        <button
          type="button"
          className="side-row side-project-head"
          onClick={onToggle}
          aria-expanded={open}
          aria-label={[name, !open && folded ? `${folded.count} ${folded.signal === 'you' ? 'need you' : 'working'}` : undefined].filter(Boolean).join(', ')}
          title={[project.name, project.goal, folderName(path)].filter(Boolean).join('\n')}
        >
          {open ? <ChevronDown size={12} className="side-chevron" aria-hidden /> : <ChevronRight size={12} className="side-chevron" aria-hidden />}
          <span className="side-row-title">{name}</span>
          {!open && folded && <Signal signal={folded.signal} count={folded.count} />}
        </button>
        <Menu
          label={`${project.name} options`}
          align="end"
          className="icon-button tiny side-item-more"
          trigger={<MoreHorizontal size={12} />}
          items={[
            project.archived ? { key: 'restore', label: 'Restore', onSelect: onArchive } : { key: 'archive', label: 'Archive', onSelect: onArchive },
            'separator' as const,
            { key: 'delete', label: 'Delete', danger: true, onSelect: onDelete },
          ]}
        />
      </div>
      {open && (
        <div className="side-rail">
          <button
            type="button"
            className={`side-row${view && !view.threadId ? ' on' : ''}${asks > 0 ? ' needs-you' : ''}`}
            onClick={() => onSelect()}
            aria-current={view && !view.threadId ? 'page' : undefined}
            aria-label={asks > 0 ? `${project.name} chat, Needs you` : `${project.name} chat`}
          >
            <span className="side-row-text">
              <span className="side-row-title">Chat</span>
              {asks > 0 && <span className="side-row-detail">{asks === 1 ? 'A decision waits on you' : `${asks} decisions wait on you`}</span>}
            </span>
            {asks > 0 && <Signal signal="you" />}
          </button>
          {visible.map(item => <WorkRow key={item.key} item={item} active={view?.threadId === item.threadId} onClick={() => onSelect(item.threadId)} />)}
          {hidden > 0 && <button type="button" className="side-more" onClick={() => setShowAll(true)}>{hidden} more</button>}
        </div>
      )}
    </div>
  )
}

/** A thread row: the title and its signal; a grey second line only when it needs you. */
function WorkRow({ item, active, onClick }: { item: WorkItem; active: boolean; onClick: () => void }) {
  const needsYou = item.signal === 'you'
  return (
    <button
      type="button"
      className={`side-row${active ? ' on' : ''}${needsYou ? ' needs-you' : ''}`}
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      aria-label={[item.title, SIGNAL_WORD[item.signal], needsYou ? item.detail : undefined].filter(Boolean).join(', ')}
      title={item.detail ? `${item.title}\n${item.detail}` : item.title}
    >
      <span className="side-row-text">
        <span className="side-row-title">{item.title}</span>
        {needsYou && item.detail && <span className="side-row-detail">{item.detail}</span>}
      </span>
      <Signal signal={item.signal} at={item.updatedAt} />
    </button>
  )
}

function TaskRow({
  path,
  session,
  folder,
  active,
  selecting,
  picked,
  onClick,
  onFork,
  onStartSelecting,
  onDelete,
}: {
  path: string
  session: SessionSummary
  /** The folder's name, for the tooltip, when there are several. */
  folder: string | undefined
  active: boolean
  selecting: boolean
  picked: boolean
  onClick: (event: MouseEvent) => void
  onFork: () => void
  onStartSelecting: (() => void) | undefined
  onDelete: () => void
}) {
  const title = session.title || 'Untitled task'
  const signal = sessionSignal(session)
  return (
    <div className={`side-item${picked ? ' picked' : ''}`}>
      <button
        type="button"
        className={`side-row${active && !selecting ? ' on' : ''}${signal === 'you' ? ' needs-you' : ''}`}
        onClick={onClick}
        {...(selecting ? { role: 'checkbox', 'aria-checked': picked } : { 'aria-current': active ? 'page' as const : undefined })}
        aria-label={selecting ? title : `${title}, ${SIGNAL_WORD[signal]}`}
        title={[title, folder].filter(Boolean).join('\n')}
      >
        {selecting && <span className={`session-check${picked ? ' on' : ''}`} aria-hidden>{picked && <Check size={10} strokeWidth={2.5} />}</span>}
        <span className="side-row-text"><span className="side-row-title">{title}</span></span>
        {!selecting && <Signal signal={signal} at={session.updatedAt} />}
      </button>
      {!selecting && (
        <Menu
          label="Task options"
          align="end"
          className="icon-button tiny side-item-more"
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
