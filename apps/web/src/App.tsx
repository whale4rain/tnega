import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Conversation } from './components/Conversation'
import type { RunSettings } from './components/Composer'
import { NewProjectDialog } from './components/project/NewProjectDialog'
import { ProjectView } from './components/project/ProjectView'
import { ProjectsPage } from './components/ProjectsPage'
import { SettingsDialog, type SettingsSection } from './components/SettingsDialog'
import { Sidebar, type PickedSession } from './components/Sidebar'
import { Workbench, WORKBENCH_MIN_WIDTH, type WorkbenchProject } from './components/workbench/Workbench'
import { enterProject, openDoc, openSideChat, openTool, persisted, restore, toggle, type WorkbenchState } from './lib/workbench'
import { useChangeCount } from './lib/hooks'
import { desktopBrowser } from './lib/desktop-browser'
import { browserAvailable, navigateBrowser } from './lib/browser-live'
import { fileOpenKind, fileUrl } from './lib/file-open'
import { FileActionsContext, type FileActions } from './components/FileMenu'
import { SHEET_QUERY } from './components/Menu'
import { WorkspaceDialog } from './components/WorkspaceDialog'
import { api, serverApi } from './lib/api'
import { HostContext, useHost, type Host } from './lib/host'
import { isRemoteWorkspace, loadServerHost, loadSources, sourceOf, type ServerSource } from './lib/servers'
import { errorText, folderName, useStoredState, useTheme } from './lib/hooks'
import { useDisplay } from './lib/display'
import { isDesktopChrome, useDesktopChrome, windowControlsSide } from './lib/desktop-chrome'
import { desktopConnections } from './lib/desktop-connections'
import { noteAppUrl, useBackLayer } from './lib/back-layers'
import { useHeldWhileClosing, useMediaQuery, usePanelMotion, WORKBENCH_OVERLAY_QUERY } from './lib/panels'
import { useDesktopUpdates } from './lib/desktop-updates'
import { UpdatingOverlay } from './components/UpdateButton'
import { WelcomeUmbrella } from './components/Welcome'
import { projectApi } from './lib/project-api'
import type { ProjectRecord } from './lib/project-types'
import type { AgentType, ApprovalMode, ConfigSnapshot, Permission, SessionSummary } from './lib/types'
import { confirmDialog, noticeDialog } from './lib/dialogs'

type Mode = 'sessions' | 'projects'

interface ProjectRoute {
  id?: string
  threadId?: string
}

function sessionFromHash(): string | undefined {
  const id = location.hash.replace(/^#\/?/, '')
  return /^[\w-]{6,}$/.test(id) ? id : undefined
}

/** `#p/<project>` or `#p/<project>/<thread>`. */
function projectFromHash(): ProjectRoute | undefined {
  const match = location.hash.match(/^#\/?p\/([\w-]+)(?:\/([\w-]+))?$/)
  if (!match) return undefined
  return { id: match[1]!, ...(match[2] ? { threadId: match[2] } : {}) }
}

/** A phone-width window, where the Workbench is a sheet over everything (SHEET_QUERY). */
function startsFolded(): boolean {
  return typeof matchMedia === 'function' && matchMedia(SHEET_QUERY).matches
}

function setHash(hash: string): void {
  if (location.hash !== hash && !(hash === '' && location.hash === '')) {
    // Keep the entry's state: an open sheet's Back guard (lib/back-layers.ts) lives there.
    history.replaceState(history.state, '', `${location.pathname}${location.search}${hash}`)
    noteAppUrl(location.href)
  }
}

export function App() {
  const [theme, setTheme] = useTheme()
  const [display, setDisplay] = useDisplay()
  const updates = useDesktopUpdates()
  const [config, setConfig] = useState<ConfigSnapshot | undefined>()
  const [savedWorkspaces, setWorkspaces] = useState<string[] | undefined>()
  // Sessions without a chosen folder start here; it is listed after the folders you added.
  const [defaultWorkspace, setDefaultWorkspace] = useState<string | undefined>()
  const localWorkspaces = savedWorkspaces && (defaultWorkspace && !savedWorkspaces.includes(defaultWorkspace) ? [...savedWorkspaces, defaultWorkspace] : savedWorkspaces)
  // Linked servers' workspaces list after this computer's, so their sessions sit in the same list.
  const [sources, setSources] = useState<ServerSource[]>([])
  const [sourcesLoaded, setSourcesLoaded] = useState(false)
  const workspaces = useMemo(() => localWorkspaces && [...localWorkspaces, ...sources.flatMap(source => source.workspaces.filter(path => !localWorkspaces.includes(path)))], [localWorkspaces, sources])
  const [workspace, setWorkspace] = useStoredState<string>('tnega.workspace', '')
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  // Which workspace the live lists were loaded for: right after a switch they still hold the last one's.
  const [sessionsFor, setSessionsFor] = useState<string | undefined>()
  const [projectsFor, setProjectsFor] = useState<string | undefined>()
  const [selectedId, setSelectedId] = useState<string | undefined>(sessionFromHash)
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 860)
  // Bumped by Ctrl+K to put the focus in the sidebar's search.
  const [searchFocus, setSearchFocus] = useState(0)
  const [dialog, setDialog] = useState<'settings' | 'workspace' | undefined>()
  const [settingsSection, setSettingsSection] = useState<SettingsSection>()
  // The Workbench: files, changes, terminal and browser, plus documents opened from the conversation.
  const [workbench, setWorkbenchState] = useState<WorkbenchState>(() => {
    try {
      const saved = restore(JSON.parse(localStorage.getItem('tnega.workbench') ?? 'null'))
      // On a phone the Workbench covers the screen: a reload opens on the conversation.
      return startsFolded() ? { ...saved, open: false } : saved
    } catch {
      return restore(null)
    }
  })
  const setWorkbench = useCallback((update: (state: WorkbenchState) => WorkbenchState) => {
    setWorkbenchState(current => {
      const next = update(current)
      localStorage.setItem('tnega.workbench', JSON.stringify(persisted(next)))
      return next
    })
  }, [])
  // The panel keeps the width the user dragged it to (the browser's old setting carries over).
  const [workbenchWidth, setWorkbenchWidth] = useState<number | undefined>(() => {
    const saved = Number(localStorage.getItem('tnega.workbenchWidth') ?? localStorage.getItem('tnega.browserWidth'))
    // Widths saved before the panel's minimum grew come back at the new minimum.
    return Number.isFinite(saved) && saved > 0 ? Math.max(WORKBENCH_MIN_WIDTH, saved) : undefined
  })
  const appRoot = useRef<HTMLDivElement>(null)
  // The frame mounts after the splash, so the saved width is applied again once it exists.
  const framed = workspaces !== undefined
  useEffect(() => {
    if (workbenchWidth) appRoot.current?.style.setProperty('--workbench-width', `${workbenchWidth}px`)
  }, [workbenchWidth, framed])
  const resizeWorkbench = useCallback((width: number) => {
    setWorkbenchWidth(width)
    localStorage.setItem('tnega.workbenchWidth', String(width))
  }, [])
  // The desktop app asks for the browser whenever the agent is about to use it.
  // Outside the desktop app the server streams its headless browser into the panel.
  const [browserReady, setBrowserReady] = useState(Boolean(desktopBrowser()))
  useEffect(() => {
    if (!desktopBrowser()) void browserAvailable().then(setBrowserReady)
  }, [])
  const editPath = useCallback((path: string) => setWorkbench(current => openTool(current, 'files', path)), [setWorkbench])
  // A file clicked in a session: HTML shows as a page in the browser, office
  // files and images preview, the rest (Markdown rendered) opens in Files.
  const openPath = useCallback((path: string) => {
    const kind = fileOpenKind(path)
    if (kind === 'page' && browserReady && workspace && !isRemoteWorkspace(workspace)) {
      setWorkbench(current => openTool(current, 'browser'))
      void navigateBrowser(fileUrl(workspace, path)).catch(() => undefined)
      return
    }
    setWorkbench(current => kind === 'preview' ? openDoc(current, { kind: 'preview', path }) : openTool(current, 'files', path))
  }, [setWorkbench, browserReady, workspace])
  const fileActions = useMemo<FileActions>(() => ({
    ...(workspace ? { workspace } : {}),
    open: openPath,
    edit: editPath,
    browser: browserReady && !isRemoteWorkspace(workspace),
  }), [workspace, openPath, editPath, browserReady])
  const showBrowser = useCallback(() => setWorkbench(current => current.open && current.active === 'browser' ? current : openTool(current, 'browser')), [setWorkbench])
  useEffect(() => desktopBrowser()?.onReveal(showBrowser), [showBrowser])
  // Ctrl+J shows or hides the Workbench; Ctrl+` opens the terminal, where the host offers one.
  // A linked server's terminal is not forwarded to this computer.
  const terminalOffered = useHost().features.terminal !== false && !isRemoteWorkspace(workspace)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      if (event.key === 'j' || event.key === 'J') {
        event.preventDefault()
        setWorkbench(toggle)
      } else if (event.key === '`' && terminalOffered) {
        event.preventDefault()
        setWorkbench(current => current.open && current.active === 'terminal' ? toggle(current) : openTool(current, 'terminal'))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setWorkbench, terminalOffered])
  const [fatal, setFatal] = useState<string | undefined>()
  const [connections] = useState(desktopConnections)
  const [leavingServer, setLeavingServer] = useState(false)
  const [mode, setMode] = useStoredState<Mode>('tnega.mode', projectFromHash() ? 'projects' : 'sessions', ['sessions', 'projects'])
  useDesktopChrome(`${mode}:${workbench.open ? workbench.active : 'none'}:${theme}`)
  const [changeCount, setChangeCount] = useChangeCount(workspace)
  const [projectRoute, setProjectRoute] = useState<ProjectRoute>(() => projectFromHash() ?? {})
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [projectsLoading, setProjectsLoading] = useState(false)
  const [newProject, setNewProject] = useState(false)

  const [agentType, setAgentType] = useStoredState<AgentType>('tnega.agentType', 'coding', ['coding', 'work', 'general'])
  const [permission, setPermission] = useStoredState<Permission>('tnega.permission', 'read-only', ['read-only', 'workspace-write', 'bypass'])
  const [approvalPreference, setApprovalMode] = useStoredState<ApprovalMode | 'default'>('tnega.approvalMode', 'default', ['manual', 'auto', 'default'])
  const approvalMode = approvalPreference === 'default' ? config?.config.approvalReview?.defaultMode ?? 'manual' : approvalPreference
  const [draftExtras, setDraftExtras] = useState<Pick<RunSettings, 'mode' | 'model' | 'reasoningEffort'>>({ mode: 'auto', reasoningEffort: 'default' })
  const draftSettings: RunSettings = { agentType, permission, approvalMode, ...draftExtras }
  const updateDraft = (patch: Partial<RunSettings>) => {
    if (patch.agentType) setAgentType(patch.agentType)
    if (patch.permission) setPermission(patch.permission)
    if (patch.approvalMode) setApprovalMode(patch.approvalMode)
    const extras: Partial<RunSettings> = {}
    if (patch.mode) extras.mode = patch.mode
    if (patch.reasoningEffort) extras.reasoningEffort = patch.reasoningEffort
    if ('model' in patch) extras.model = patch.model
    if (Object.keys(extras).length) setDraftExtras(current => ({ ...current, ...extras }))
  }

  // --- bootstrapping -------------------------------------------------------

  useEffect(() => {
    api.config().then(setConfig, reason => setFatal(errorText(reason)))
    api.workspaces().then(result => {
      setDefaultWorkspace(result.defaultWorkspace)
      setWorkspaces(result.workspaces)
      // A workspace on a linked server is checked once its server answers, below.
      if (!isRemoteWorkspace(workspace) && !result.workspaces.includes(workspace) && workspace !== result.defaultWorkspace) setWorkspace(result.defaultWorkspace ?? result.workspaces[0] ?? '')
    }, reason => setFatal(errorText(reason)))
    // `workspace` is only consulted once, to validate the stored choice.
  }, [])

  const reloadSources = useCallback(() => {
    void loadSources().then(next => {
      setSources(next)
      setSourcesLoaded(true)
    })
  }, [])
  useEffect(reloadSources, [reloadSources])

  // The open workspace's server: its settings (models) and what it offers (no terminal or browser here).
  const source = sourceOf(sources, workspace)
  const sourceId = isRemoteWorkspace(workspace) ? source?.server.id : undefined
  const sourceReady = source?.state === 'ready'
  const [remote, setRemote] = useState<{ id: string; config?: ConfigSnapshot; host?: Host }>()
  useEffect(() => {
    if (!sourceId || !sourceReady) return
    let live = true
    setRemote(current => current?.id === sourceId ? current : { id: sourceId })
    serverApi(sourceId).config().then(next => { if (live) setRemote(current => ({ ...current, id: sourceId, config: next })) }, () => {})
    loadServerHost(sourceId).then(next => { if (live) setRemote(current => ({ ...current, id: sourceId, host: next })) }, () => {})
    return () => { live = false }
  }, [sourceId, sourceReady])
  // A server's workspace whose server was removed, or that dropped it from its list, gives way to this computer's default.
  useEffect(() => {
    if (!isRemoteWorkspace(workspace) || !sourcesLoaded || !localWorkspaces) return
    if (source && (source.state !== 'ready' || source.workspaces.includes(workspace))) return
    setWorkspace(defaultWorkspace ?? localWorkspaces[0] ?? '')
  }, [workspace, source, sourcesLoaded, defaultWorkspace, localWorkspaces, setWorkspace])
  const onServer = isRemoteWorkspace(workspace)
  const remoteHere = sourceId !== undefined && remote?.id === sourceId ? remote : undefined
  // Never this computer's settings or features for a server's workspace, even before its server answers.
  const viewConfig = onServer ? remoteHere?.config : config
  const setViewConfig = useCallback((next: ConfigSnapshot) => {
    if (sourceId) setRemote(current => current?.id === sourceId ? { ...current, config: next } : current)
    else if (!isRemoteWorkspace(workspace)) setConfig(next)
  }, [sourceId, workspace])
  const pageHost = useHost()
  const viewHost: Host = onServer ? remoteHere?.host ?? { server: true, features: { folderPicker: false, folderList: false, terminal: false, browser: false, signIn: true } } : pageHost

  // When the desktop app fell back to this computer because the saved remote server could not be reached, say why once.
  useEffect(() => {
    if (connections?.page !== 'local') return
    let live = true
    void connections.state().then(state => {
      if (!live || !state?.error) return
      try {
        if (sessionStorage.getItem('tnega.connectionNotice') === state.error) return
        sessionStorage.setItem('tnega.connectionNotice', state.error)
      } catch { /* storage is optional */ }
      void noticeDialog('Switched back to this computer', `${state.error}\n\nYou can reconnect in Settings → Connection.`)
    }, () => {})
    return () => { live = false }
  }, [connections])

  const refreshSessions = useCallback(() => {
    if (!workspace) return
    api.sessions(workspace).then(result => setSessions(result.sessions), () => {})
  }, [workspace])

  useEffect(() => {
    setSessions([])
    if (!workspace) return
    setSessionsLoading(true)
    let cancelled = false
    api.sessions(workspace)
      .then(result => {
        if (cancelled) return
        setSessions(result.sessions)
        setSessionsFor(workspace)
        // A linked session from another workspace can't be opened here: say so
        // once, and drop the link so a reload does not ask again.
        const linked = sessionFromHash()
        if (linked && !result.sessions.some(s => s.id === linked)) {
          setSelectedId(undefined)
          history.replaceState(history.state, '', `${location.pathname}${location.search}`)
          noteAppUrl(location.href)
          void noticeDialog(
            'Session not in this folder',
            `${folderName(workspace)} has no session ${linked}. It may belong to another workspace: switch to that folder in the sidebar to open it.`,
          )
        }
      }, reason => !cancelled && setFatal(errorText(reason)))
      .finally(() => !cancelled && setSessionsLoading(false))
    return () => {
      cancelled = true
    }
  }, [workspace])

  const refreshProjects = useCallback(() => {
    if (!workspace) return
    projectApi.list(workspace).then(result => setProjects(result.projects), () => {})
  }, [workspace])

  // The sidebar lists projects next to sessions, so they load in either mode.
  useEffect(() => {
    setProjects([])
    if (!workspace) return
    setProjectsLoading(true)
    let cancelled = false
    projectApi.list(workspace)
      .then(result => {
        if (cancelled) return
        setProjects(result.projects)
        setProjectsFor(workspace)
      }, () => {})
      .finally(() => !cancelled && setProjectsLoading(false))
    return () => {
      cancelled = true
    }
  }, [workspace])

  // Status lights follow projects' threads and sessions' runs, including ones not on screen.
  useEffect(() => {
    if (!workspace) return
    const timer = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      refreshProjects()
      refreshSessions()
    }, 20_000)
    return () => clearInterval(timer)
  }, [workspace, refreshProjects, refreshSessions])

  // A project screen puts its own tabs (Board, Library, Routines, threads) at the
  // front of the same Workbench a session uses, and renders them into a slot.
  const [projectSlot, setProjectSlot] = useState<HTMLDivElement | null>(null)
  // In the desktop app the open Workbench's top row sits beside the window controls; the header actions go there.
  const [titleBar, setTitleBar] = useState<HTMLDivElement | null>(null)
  // A Workbench floating over a narrow window starts under the title bar, so the header keeps its actions.
  const workbenchFloats = useMediaQuery(WORKBENCH_OVERLAY_QUERY)
  const workbenchOpen = workbench.open && Boolean(workspace)
  // While the panel slides out the actions stay in its title strip, which is pinned beside the window
  // controls, and move back into the header once the header reaches them: they never travel.
  const titleStripShown = useHeldWhileClosing(workbenchOpen)
  // Only Windows/Linux host native controls on the top-right; macOS keeps actions in the panel header.
  const titleSlot = isDesktopChrome() && windowControlsSide() === 'right' && titleStripShown && !workbenchFloats ? titleBar : null
  // Both side panels stay mounted once shown, so folding them slides instead of rebuilding their content.
  // The open session, which the temporary chat offers to read.
  const openSessionSummary = mode === 'sessions' && selectedId ? sessions.find(session => session.id === selectedId) : undefined
  const openSessionTitle = openSessionSummary?.title
  const openSession = useMemo(() => (selectedId && openSessionTitle !== undefined ? { id: selectedId, title: openSessionTitle } : undefined), [selectedId, openSessionTitle])
  // On a phone the sidebar and the Workbench are sheets: Back folds them (lib/back-layers.ts).
  const sheets = useMediaQuery(SHEET_QUERY)
  useBackLayer(sidebarOpen, () => setSidebarOpen(false), sheets)
  useBackLayer(workbenchOpen, () => setWorkbench(current => ({ ...current, open: false })), sheets)
  const [workbenchShown, setWorkbenchShown] = useState(workbenchOpen)
  if (workbenchOpen && !workbenchShown) setWorkbenchShown(true)
  const panelsMoving = usePanelMotion(`${sidebarOpen}/${workbenchOpen}`)
  const [projectTabs, setProjectTabs] = useState<WorkbenchProject['tabs']>([])
  const activeProject = mode === 'projects' && workspace ? projectRoute.id : undefined
  // Adjusted while rendering rather than in an effect, so a double render (StrictMode)
  // applies the same idempotent change instead of comparing the project with itself.
  const [enteredProject, setEnteredProject] = useState<string | undefined>(undefined)
  if (enteredProject !== activeProject) {
    setEnteredProject(activeProject)
    setWorkbench(current => enterProject(current, activeProject, enteredProject, startsFolded()))
  }

  // --- selection mirrors the URL hash so sessions and projects are linkable --

  const select = useCallback((id: string | undefined) => {
    setMode('sessions')
    setSelectedId(id)
    // Transcripts belong to the session being left; the workspace tools stay.
    setWorkbench(current => ({ ...current, docs: current.docs.filter(doc => doc.kind !== 'subagent'), ...(current.active.startsWith('subagent:') ? { active: 'files' } : {}) }))
    setHash(id ? `#${id}` : '')
    if (window.innerWidth <= 860) setSidebarOpen(false)
  }, [setMode, setWorkbench])

  const openProject = useCallback((id: string | undefined, threadId?: string) => {
    setMode('projects')
    setProjectRoute({ ...(id ? { id } : {}), ...(threadId ? { threadId } : {}) })
    setHash(id ? `#p/${id}${threadId ? `/${threadId}` : ''}` : '')
    if (window.innerWidth <= 860) setSidebarOpen(false)
  }, [setMode])

  useEffect(() => {
    const onHash = () => {
      const project = projectFromHash()
      if (project) {
        setMode('projects')
        setProjectRoute(project)
      } else {
        setSelectedId(sessionFromHash())
      }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [setMode])

  // --- keyboard -------------------------------------------------------------

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey
      if (mod && event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault()
        if (mode === 'projects') setNewProject(true)
        else {
          // A new session starts in the default folder, like the sidebar's New session button.
          if (defaultWorkspace) setWorkspace(defaultWorkspace)
          select(undefined)
        }
      } else if (mod && !event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault()
        setSidebarOpen(open => !open)
      } else if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSidebarOpen(true)
        setSearchFocus(count => count + 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [select, mode, defaultWorkspace, setWorkspace])

  // --- actions ---------------------------------------------------------------

  const chooseWorkspace = (path: string) => {
    if (path === workspace) return
    setWorkspace(path)
    if (mode === 'projects') openProject(undefined)
    else select(undefined)
  }

  const removeWorkspace = async (path: string) => {
    try {
      const result = await api.removeWorkspace(path)
      setWorkspaces(result.workspaces)
      if (path === workspace) {
        setWorkspace(defaultWorkspace ?? result.workspaces[0] ?? '')
        select(undefined)
      }
    } catch (reason) {
      void noticeDialog('Something went wrong', errorText(reason))
    }
  }

  /** Sidebar items can live in any workspace; acting on one makes it current. */
  const enterWorkspace = (path: string) => {
    if (path !== workspace) setWorkspace(path)
  }

  const forkSession = async (path: string, id: string) => {
    try {
      const { session } = await api.forkSession(path, id)
      if (path === workspace) setSessions(list => [session, ...list])
      else setWorkspace(path)
      select(session.id)
    } catch (reason) {
      void noticeDialog('Something went wrong', errorText(reason))
    }
  }

  const deleteSession = async (path: string, session: SessionSummary): Promise<boolean> => {
    if (!await confirmDialog({
      title: 'Delete session?',
      message: `“${session.title || 'Untitled session'}” will be deleted. This can't be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    })) return false
    try {
      await api.deleteSession(path, session.id)
      if (path !== workspace) return true
      setSessions(list => list.filter(s => s.id !== session.id))
      if (session.id === selectedId) select(undefined)
      return true
    } catch (reason) {
      void noticeDialog('Something went wrong', errorText(reason))
      return false
    }
  }

  /** Deletes several sessions, possibly from several workspaces, after one confirmation. */
  const deleteSessions = async (picked: PickedSession[]): Promise<boolean> => {
    if (picked.length === 0) return false
    const names = picked.slice(0, 3).map(({ session }) => `“${session.title || 'Untitled session'}”`)
    const more = picked.length - names.length
    if (!await confirmDialog({
      title: picked.length === 1 ? 'Delete session?' : `Delete ${picked.length} sessions?`,
      message: `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''} will be deleted. This can't be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    })) return false
    const results = await Promise.allSettled(picked.map(({ path, session }) => api.deleteSession(path, session.id)))
    const deleted = picked.filter((_, index) => results[index]?.status === 'fulfilled')
    const here = new Set(deleted.filter(item => item.path === workspace).map(item => item.session.id))
    if (here.size) setSessions(list => list.filter(s => !here.has(s.id)))
    if (selectedId && here.has(selectedId)) select(undefined)
    const failed = results.flatMap(result => result.status === 'rejected' ? [errorText(result.reason)] : [])
    if (failed.length) {
      void noticeDialog(
        failed.length === picked.length ? 'Nothing was deleted' : `${failed.length} of ${picked.length} sessions weren't deleted`,
        [...new Set(failed)].join('\n'),
      )
    }
    return deleted.length > 0
  }

  const archiveProject = async (path: string, project: ProjectRecord): Promise<boolean> => {
    try {
      const { project: updated } = await projectApi.archive(path, project.id, !project.archived)
      if (path === workspace) setProjects(list => list.map(item => item.id === updated.id ? { ...item, ...updated } : item))
      return true
    } catch (reason) {
      void noticeDialog('Something went wrong', errorText(reason))
      return false
    }
  }

  const deleteProject = async (path: string, project: ProjectRecord): Promise<boolean> => {
    if (!await confirmDialog({
      title: 'Delete project?',
      message: `“${project.name}” will be deleted with all of its threads, memory and library. This can't be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    })) return false
    try {
      await projectApi.remove(path, project.id)
      if (path !== workspace) return true
      setProjects(list => list.filter(item => item.id !== project.id))
      if (mode === 'projects' && projectRoute.id === project.id) openProject(undefined)
      return true
    } catch (reason) {
      void noticeDialog('Something went wrong', errorText(reason))
      return false
    }
  }

  // --- render -----------------------------------------------------------------

  const backToComputer = async () => {
    if (!connections || leavingServer) return
    setLeavingServer(true)
    try {
      const answer = await connections.use('local')
      if ('error' in answer) {
        setFatal(answer.error)
        setLeavingServer(false)
      }
    } catch (reason) {
      setFatal(errorText(reason))
      setLeavingServer(false)
    }
  }

  if (fatal && !workspaces) {
    const onRemote = connections?.page === 'server'
    return (
      <div className="splash">
        <span className="brand-mark large" aria-hidden />
        <h1>Can't reach the tnega server</h1>
        <p className="muted">{fatal}</p>
        {onRemote
          ? <p className="muted small">The remote server is not answering right now. Try reloading, or switch back to this computer.</p>
          : <p className="muted small">Start it with <code>pnpm tnega web</code>, then reload this page.</p>}
        <div className="splash-actions">
          <button type="button" className="button primary" onClick={() => location.reload()}>Reload</button>
          {onRemote && (
            <button type="button" className="button secondary" disabled={leavingServer} onClick={() => void backToComputer()}>
              {leavingServer ? 'Switching…' : 'Back to this computer'}
            </button>
          )}
        </div>
      </div>
    )
  }

  if (!workspaces) {
    return (
      <div className="splash">
        <span className="brand-mark large pulse" aria-hidden />
        {connections?.page === 'server' && (
          <button type="button" className="button ghost" disabled={leavingServer} onClick={() => void backToComputer()}>
            {leavingServer ? 'Switching…' : 'Back to this computer'}
          </button>
        )}
      </div>
    )
  }

  return (
    <FileActionsContext.Provider value={fileActions}>
    <div
      className={`app${sidebarOpen ? ' sidebar-open' : ' sidebar-closed'}${workbenchOpen ? ' workbench-open' : ''}${panelsMoving ? ' panels-moving' : ''}`}
      ref={appRoot}
    >
      {sidebarOpen && <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />}
      <Sidebar
        open={sidebarOpen}
        updates={updates}
        workspaces={workspaces}
        defaultWorkspace={defaultWorkspace}
        workspace={workspace || undefined}
        onAddWorkspace={() => setDialog('workspace')}
        onRemoveWorkspace={path => void removeWorkspace(path)}
        sessions={sessions}
        sessionsLoading={sessionsLoading}
        selectedId={selectedId}
        onSelectSession={(path, id) => { enterWorkspace(path); select(id) }}
        onNewSession={path => { enterWorkspace(path); select(undefined) }}
        onForkSession={(path, id) => void forkSession(path, id)}
        onDeleteSession={deleteSession}
        onDeleteSessions={deleteSessions}
        onRefresh={() => { refreshSessions(); refreshProjects(); reloadSources() }}
        focusSearch={searchFocus}
        onOpenSettings={() => setDialog('settings')}
        theme={theme}
        onThemeChange={setTheme}
        onCollapse={() => setSidebarOpen(false)}
        sources={sources}
        onOpenServers={() => { setSettingsSection('servers'); setDialog('settings') }}
        mode={mode}
        projects={projects}
        projectsLoading={projectsLoading}
        listsReady={sessionsFor === workspace && projectsFor === workspace}
        onArchiveProject={archiveProject}
        onDeleteProject={deleteProject}
        selectedProjectId={projectRoute.id}
        onSelectProject={(path, id) => { enterWorkspace(path); openProject(id) }}
        onNewProject={path => { enterWorkspace(path); setNewProject(true) }}
        onOpenProjects={() => openProject(undefined)}
      />

      <HostContext.Provider value={viewHost}>
      {workspace && mode === 'projects' && (projectRoute.id
        ? (
          <ProjectView
            key={projectRoute.id}
            workspace={workspace}
            projectId={projectRoute.id}
            threadId={projectRoute.threadId}
            config={viewConfig}
            onConfigChanged={setViewConfig}
            onOpenThread={threadId => openProject(projectRoute.id, threadId)}
            onDeleted={() => {
              setProjects(list => list.filter(p => p.id !== projectRoute.id))
              openProject(undefined)
            }}
            onChanged={refreshProjects}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen(open => !open)}
            workbench={workbench}
            onWorkbench={setWorkbench}
            panelSlot={projectSlot}
            onPanelTabs={setProjectTabs}
            titleSlot={titleSlot}
          />
        )
        : (
          <ProjectsPage
            workspaces={workspaces}
            workspace={workspace}
            projects={projects}
            onOpen={(path, id) => { enterWorkspace(path); openProject(id) }}
            onNewProject={() => setNewProject(true)}
            header={!sidebarOpen && (
              <button type="button" className="text-button header-word" onClick={() => setSidebarOpen(true)} aria-label="Show sidebar" title="Show sidebar (Ctrl+B)">
                Sidebar
              </button>
            )}
          />
        ))}

      {mode === 'projects' && workspace ? null : workspace
        ? (
          <Conversation
            onConfigSaved={setViewConfig}
            workspace={workspace}
            sessionId={selectedId}
            config={viewConfig}
            draftSettings={draftSettings}
            onDraftSettingsChange={updateDraft}
            onSessionCreated={session => {
              setSessions(list => [session, ...list.filter(s => s.id !== session.id)])
              select(session.id)
            }}
            onSessionsChanged={refreshSessions}
            onSessionDeleted={id => {
              setSessions(list => list.filter(s => s.id !== id))
              select(undefined)
            }}
            recentSessions={sessions}
            onOpenSession={select}
            onOpenSettings={() => setDialog('settings')}
            onOpenSubagent={(id, label) => setWorkbench(current => openDoc(current, { kind: 'subagent', id, label }))}
            onOpenFile={path => setWorkbench(current => openDoc(current, { kind: 'preview', path }))}
            onOpenPath={openPath}
            onOpenChange={path => setWorkbench(current => openTool(current, 'changes', path))}
            {...(browserReady ? { onBrowserActivity: showBrowser } : {})}
            onToggleWorkbench={() => setWorkbench(toggle)}
            onTemporaryChat={() => setWorkbench(current => openSideChat(current))}
            onAside={(question, session) => setWorkbench(current => openSideChat(current, { question, ...(session ? { session } : {}) }))}
            workbenchOpen={workbench.open}
            changeCount={changeCount}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={() => setSidebarOpen(open => !open)}
            titleSlot={titleSlot}
          />
        )
        : (
          <main className="welcome">
            <WelcomeUmbrella />
            <h1>Welcome to tnega</h1>
            <p>Pick a folder for the agent to work in. You can switch between workspaces at any time.</p>
            <button type="button" className="button primary large" onClick={() => setDialog('workspace')}>
              Open a folder
            </button>
          </main>
        )}

      {workbenchShown && workspace && (
        <Workbench
          key={workspace}
          open={workbenchOpen}
          workspace={workspace}
          state={workbench}
          onChange={setWorkbench}
          onClose={() => setWorkbench(toggle)}
          width={workbenchWidth}
          onResize={resizeWorkbench}
          browser={browserReady}
          changeCount={changeCount}
          onChangeCount={setChangeCount}
          project={activeProject ? { tabs: projectTabs, slot: setProjectSlot } : undefined}
          titleSlot={setTitleBar}
          sessionId={mode === 'sessions' ? selectedId : undefined}
          session={openSession}
        />
      )}

      {newProject && workspace && (
        <NewProjectDialog
          workspace={workspace}
          workspaces={workspaces}
          defaultWorkspace={defaultWorkspace}
          onClose={() => setNewProject(false)}
          onCreated={(project, path) => {
            if (path === workspace) setProjects(list => [project, ...list])
            else setWorkspace(path)
            openProject(project.id)
          }}
        />
      )}
      </HostContext.Provider>
      <UpdatingOverlay updates={updates} />
      {dialog === 'settings' &&<SettingsDialog config={config} workspace={workspace} sessionId={mode === 'sessions' ? selectedId : undefined} updates={updates} theme={theme} onThemeChange={setTheme} display={display} onDisplayChange={setDisplay} onClose={() => { setDialog(undefined); setSettingsSection(undefined) }} onSaved={setConfig} initialSection={settingsSection} onServersChanged={reloadSources} {...(source && onServer ? { serverName: source.server.label } : {})} onOpenSession={session => {
        setDialog(undefined)
        if (session.kind === 'thread' && session.projectId) openProject(session.projectId, session.threadId)
        else select(session.id)
      }} />}
      {dialog === 'workspace' && (
        <WorkspaceDialog
          onClose={() => setDialog(undefined)}
          onAdded={(path, all) => {
            setWorkspaces(all)
            chooseWorkspace(path)
          }}
        />
      )}
    </div>
    </FileActionsContext.Provider>
  )
}
