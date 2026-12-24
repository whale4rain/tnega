import { PullRequestList } from './components/github/PullRequestList'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Conversation } from './components/Conversation'
import type { RunSettings } from './components/Composer'
import { FolderPicker, HomeLists } from './components/Home'
import { SearchWindow } from './components/SearchWindow'
import { Sidebar, type PickedSession, type SidebarView } from './components/Sidebar'
import { useWorkLists } from './lib/work-lists'
import { allWork, sessionKind, type WorkItem } from './lib/work-items'
import type { SettingsSection } from './components/SettingsDialog'
import type { ChangeRequest } from './components/artifacts/ArtifactFull'
import type { WorkbenchProject } from './components/workbench/Workbench'
import { enterProject, openDoc, openSideChat, openTool, persisted, restore, SIDE_CHAT_KEY, toggle, type WorkbenchState } from './lib/workbench'
import { panelShortcut } from './lib/panel-shortcuts'
import { useChangeCount } from './lib/hooks'
import { desktopBrowser } from './lib/desktop-browser'
import { browserAvailable, insertIntoComposer, navigateBrowser } from './lib/browser-live'
import { fileOpenKind, fileUrl } from './lib/file-open'
import { FileActionsContext, type FileActions } from './components/FileMenu'
import { SHEET_QUERY } from './components/Menu'
import { api, serverApi } from './lib/api'
import { HostContext, useHost, type Host } from './lib/host'
import { isRemoteWorkspace, loadServerHost, loadSources, parseWorkspace, sourceOf, type ServerSource } from './lib/servers'
import { errorText, folderName, lazyWithPrefetch, scheduleIdle, useStoredState, useTheme } from './lib/hooks'
import { useDisplay } from './lib/display'
import { isDesktopChrome, useDesktopChrome, windowControlsSide } from './lib/desktop-chrome'
import { noteAppUrl, useBackLayer } from './lib/back-layers'
import { useHeldWhileClosing, useMediaQuery, usePanelMotion, WORKBENCH_OVERLAY_QUERY } from './lib/panels'
import { useDesktopUpdates } from './lib/desktop-updates'
import { UpdatingOverlay } from './components/UpdateButton'
import { WelcomeUmbrella } from './components/Welcome'
import { projectApi } from './lib/project-api'
import type { ProjectRecord } from './lib/project-types'
import type { AgentType, ApprovalMode, ConfigSnapshot, Permission, SessionSummary } from './lib/types'
import { confirmDialog, noticeDialog } from './lib/dialogs'

const NewProjectDialog = lazy(() => import('./components/project/NewProjectDialog').then(m => ({ default: m.NewProjectDialog })))
const ProjectView = lazy(() => import('./components/project/ProjectView').then(m => ({ default: m.ProjectView })))
const SettingsDialogLoader = lazyWithPrefetch(() => import('./components/SettingsDialog').then(m => m.SettingsDialog))
const SettingsDialog = SettingsDialogLoader.Component
const ArtifactFull = lazy(() => import('./components/artifacts/ArtifactFull').then(m => ({ default: m.ArtifactFull })))
const ArtifactsPage = lazy(() => import('./components/artifacts/ArtifactsPage').then(m => ({ default: m.ArtifactsPage })))
const SkiesPageLoader = lazyWithPrefetch(() => import('./components/project/SkiesPage').then(m => m.SkiesPage))
const SkiesPage = SkiesPageLoader.Component
const WorkbenchLoader = lazyWithPrefetch(() => import('./components/workbench/Workbench').then(m => m.Workbench))
const Workbench = WorkbenchLoader.Component
const WorkspaceDialog = lazy(() => import('./components/WorkspaceDialog').then(m => ({ default: m.WorkspaceDialog })))

/** Keep aligned with WORKBENCH_MIN_WIDTH in Workbench.tsx without statically importing that chunk. */
const WORKBENCH_MIN_WIDTH = 320
const PROJECT_LOADING = <div className="lazy-fallback" data-label="Opening project…" aria-busy="true" />
const SKIES_LOADING = <div className="lazy-fallback" data-label="Opening skies…" aria-busy="true" />
const ARTIFACTS_LOADING = <div className="lazy-fallback" data-label="Opening artifacts…" aria-busy="true" />
const ARTIFACT_LOADING = <div className="lazy-fallback" data-label="Opening artifact…" aria-busy="true" />
const WORKBENCH_LOADING = <div className="lazy-fallback" data-label="Loading panel…" aria-busy="true" />

function formatChangeContext(request: Omit<ChangeRequest, 'text' | 'sessionId'>): string {
  return `About the artifact “${request.title}” (artifact_id ${request.artifactId}, now v${request.version}). Publish the change as its next version with publish_artifact.`
}

type Mode = 'sessions' | 'projects'

const NO_WORKSPACES: string[] = []

interface ProjectRoute {
  id?: string
  threadId?: string
}

function sessionFromHash(): string | undefined {
  const id = location.hash.replace(/^#\/?/, '')
  return /^[\w-]{6,}$/.test(id) && id !== 'artifacts' && id !== 'skies' ? id : undefined
}

/** Every project's sky at once (`#skies`, docs/design/app.md, "Sky"). */
function skiesFromHash(): boolean {
  return /^#\/?skies$/.test(location.hash)
}

/** The Artifacts page (`#artifacts`) or one artifact filling the main area (`#artifacts/<id>`). */
type ArtifactRoute = { kind: 'all' } | { kind: 'one'; id: string; from?: 'all' | undefined }

function artifactFromHash(): ArtifactRoute | undefined {
  const match = location.hash.match(/^#\/?artifacts(?:\/([\w.-]+))?$/)
  if (!match) return undefined
  return match[1] ? { kind: 'one', id: match[1] } : { kind: 'all' }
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
  const [artifactRoute, setArtifactRoute] = useState<ArtifactRoute | undefined>(artifactFromHash)
  const [skiesOpen, setSkiesOpen] = useState(skiesFromHash)
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 860)
  // The search window (Ctrl+K, or the search button atop the sidebar).
  const [searching, setSearching] = useState(false)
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
  // Prefetch the Workbench shell and Settings dialog once the main view is idle so
  // first-time opens don't hit Suspense's ~300ms fallback throttle.
  useEffect(() => {
    if (!framed) return
    return scheduleIdle(() => {
      void WorkbenchLoader.prefetch()
      void SettingsDialogLoader.prefetch()
    }, 1200, 350)
  }, [framed])
  const resizeDraft = useRef<number | undefined>(undefined)
  const resizeFrame = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    if (resizeFrame.current !== undefined) cancelAnimationFrame(resizeFrame.current)
  }, [])
  const previewWorkbenchWidth = useCallback((width: number) => {
    resizeDraft.current = width
    if (resizeFrame.current !== undefined) return
    resizeFrame.current = requestAnimationFrame(() => {
      resizeFrame.current = undefined
      if (resizeDraft.current !== undefined) appRoot.current?.style.setProperty('--workbench-width', `${resizeDraft.current}px`)
    })
  }, [])
  const resizeWorkbench = useCallback((width: number) => {
    if (resizeFrame.current !== undefined) {
      cancelAnimationFrame(resizeFrame.current)
      resizeFrame.current = undefined
    }
    resizeDraft.current = undefined
    appRoot.current?.style.setProperty('--workbench-width', `${width}px`)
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
  // Ctrl+J shows or hides the Workbench. Ctrl+Shift+D, Ctrl+Shift+F, Ctrl+` and Ctrl+; open Changes,
  // Files, the terminal (where the host offers one) and the side chat, and hide the panel again when
  // that tab is already in front. A linked server's terminal is not forwarded to this computer.
  const terminalOffered = useHost().features.terminal !== false && !isRemoteWorkspace(workspace)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return
      if (!event.shiftKey && (event.key === 'j' || event.key === 'J')) {
        event.preventDefault()
        setWorkbench(toggle)
        return
      }
      const target = panelShortcut(event)
      if (!target || (target === 'terminal' && !terminalOffered)) return
      event.preventDefault()
      const key = target === 'sidechat' ? SIDE_CHAT_KEY : target
      setWorkbench(current => current.open && current.active === key ? toggle(current)
        : target === 'sidechat' ? openSideChat(current) : openTool(current, target))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setWorkbench, terminalOffered])
  const [fatal, setFatal] = useState<string | undefined>()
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
  const [draftExtras, setDraftExtras] = useState<Pick<RunSettings, 'model' | 'reasoningEffort'>>({ reasoningEffort: 'default' })
  const draftSettings = useMemo<RunSettings>(() => ({ agentType, permission, approvalMode, ...draftExtras }), [agentType, permission, approvalMode, draftExtras])
  const updateDraft = useCallback((patch: Partial<RunSettings>) => {
    if (patch.agentType) setAgentType(patch.agentType)
    if (patch.permission) setPermission(patch.permission)
    if (patch.approvalMode) setApprovalMode(patch.approvalMode)
    const extras: Partial<RunSettings> = {}
    if (patch.reasoningEffort) extras.reasoningEffort = patch.reasoningEffort
    if ('model' in patch) extras.model = patch.model
    if (Object.keys(extras).length) setDraftExtras(current => ({ ...current, ...extras }))
  }, [setAgentType, setPermission, setApprovalMode])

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

  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace

  const refreshSessions = useCallback(() => {
    const target = workspace
    if (!target) return
    api.sessions(target).then(result => {
      if (workspaceRef.current === target) setSessions(result.sessions)
    }, () => {})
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
      }, reason => {
        if (!cancelled && !isRemoteWorkspace(workspace)) setFatal(errorText(reason))
      })
      .finally(() => !cancelled && setSessionsLoading(false))
    return () => {
      cancelled = true
    }
  }, [workspace])

  const refreshProjects = useCallback(() => {
    const target = workspace
    if (!target) return
    projectApi.list(target).then(result => {
      if (workspaceRef.current === target) setProjects(result.projects)
    }, () => {})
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

  // Every folder's sessions and projects, for the sidebar, Home and search.
  const work = useWorkLists({
    workspaces: workspaces ?? NO_WORKSPACES,
    workspace: workspace || undefined,
    sessions,
    projects,
    ready: sessionsFor === workspace && projectsFor === workspace && !sessionsLoading && !projectsLoading,
    onRefreshCurrent: () => { refreshSessions(); refreshProjects() },
  })
  const workItems = useMemo(() => allWork(work.lists), [work.lists])
  const inProject = mode === 'projects' && Boolean(projectRoute.id)
  const sidebarView: SidebarView = inProject && projectRoute.id
    ? { kind: 'project', path: workspace, id: projectRoute.id, threadId: projectRoute.threadId }
    : artifactRoute?.kind === 'all' || (artifactRoute?.kind === 'one' && artifactRoute.from === 'all') ? { kind: 'artifacts' }
    : selectedId ? { kind: 'session', path: workspace, id: selectedId } : { kind: 'home' }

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
  // Opening a task shows its kind of work in the sidebar, so the task is in the list beside it.
  const openSessionKind = openSessionSummary && sessionKind(openSessionSummary)
  useEffect(() => {
    if (openSessionKind) setAgentType(openSessionKind)
  }, [selectedId, openSessionKind, setAgentType])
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
    setArtifactRoute(undefined)
    setSkiesOpen(false)
    setSelectedId(id)
    // Transcripts belong to the session being left; the workspace tools stay.
    setWorkbench(current => ({ ...current, docs: current.docs.filter(doc => doc.kind !== 'subagent'), ...(current.active.startsWith('subagent:') ? { active: 'files' } : {}) }))
    setHash(id ? `#${id}` : '')
    if (window.innerWidth <= 860) setSidebarOpen(false)
  }, [setMode, setWorkbench])

  const openProject = useCallback((id: string | undefined, threadId?: string) => {
    setMode('projects')
    setArtifactRoute(undefined)
    setSkiesOpen(false)
    setProjectRoute({ ...(id ? { id } : {}), ...(threadId ? { threadId } : {}) })
    setHash(id ? `#p/${id}${threadId ? `/${threadId}` : ''}` : '')
    if (window.innerWidth <= 860) setSidebarOpen(false)
  }, [setMode])

  /** Opens a task or a project thread from Home or search, in its own folder. */
  const openItem = useCallback((item: WorkItem) => {
    if (item.path !== workspace) setWorkspace(item.path)
    if (item.project) openProject(item.project.id, item.threadId)
    else select(item.sessionId)
  }, [workspace, setWorkspace, openProject, select])

  useEffect(() => {
    const onHash = () => {
      const project = projectFromHash()
      const artifacts = artifactFromHash()
      setSkiesOpen(skiesFromHash())
      if (skiesFromHash()) {
        setMode('sessions')
        setArtifactRoute(undefined)
      } else if (artifacts) {
        setMode('sessions')
        setArtifactRoute(artifacts)
      } else if (project) {
        setArtifactRoute(undefined)
        setMode('projects')
        setProjectRoute(project)
      } else {
        setMode('sessions')
        setArtifactRoute(undefined)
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
        select(undefined)
      } else if (mod && !event.shiftKey && event.key.toLowerCase() === 'b') {
        event.preventDefault()
        setSidebarOpen(open => !open)
      } else if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setSearching(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [select])

  // --- actions ---------------------------------------------------------------

  const chooseWorkspace = useCallback((path: string) => {
    if (path === workspace) return
    setWorkspace(path)
    select(undefined)
  }, [workspace, setWorkspace, select])

  const removeWorkspace = useCallback(async (path: string) => {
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
  }, [workspace, defaultWorkspace, setWorkspace, select])

  /** Sidebar items can live in any workspace; acting on one makes it current. */
  const enterWorkspace = (path: string) => {
    if (path !== workspace) setWorkspace(path)
  }

  // --- artifacts (docs/design/app.md, "Artifacts") ----------------------------

  const openArtifacts = () => {
    setMode('sessions')
    setSkiesOpen(false)
    setArtifactRoute({ kind: 'all' })
    setHash('#artifacts')
    if (window.innerWidth <= 860) setSidebarOpen(false)
  }
  const openArtifactFull = useCallback((id: string, from?: 'all') => {
    setMode('sessions')
    setSkiesOpen(false)
    setArtifactRoute({ kind: 'one', id, ...(from ? { from } : {}) })
    setHash(`#artifacts/${id}`)
    // It fills the main area, so the side panel folds away to give it the room.
    setWorkbench(current => ({ ...current, open: false }))
  }, [setMode, setWorkbench])
  /** The Sky tab's "All skies": every project's sky fills the main area. */
  const openSkies = useCallback(() => {
    setMode('sessions')
    setArtifactRoute(undefined)
    setSkiesOpen(true)
    setHash('#skies')
    setWorkbench(current => ({ ...current, open: false }))
  }, [setMode, setWorkbench])
  /** In the chat an artifact opens as a side-panel tab; on a phone it fills the screen. */
  const openArtifact = useCallback((id: string, label: string) => {
    if (startsFolded()) openArtifactFull(id)
    else setWorkbench(current => openDoc(current, { kind: 'library', id, label }))
  }, [openArtifactFull, setWorkbench])
  const closeArtifact = () => {
    if (artifactRoute?.kind === 'one' && artifactRoute.from === 'all') openArtifacts()
    else select(selectedId)
  }
  /** "Ask for a change": back to the task that made it, with the request in its composer. */
  const askForChange = (request: ChangeRequest) => {
    select(request.sessionId && sessions.some(session => session.id === request.sessionId) ? request.sessionId : selectedId)
    const context = { label: `About ${request.title}`, text: formatChangeContext(request) }
    // The task's composer mounts with this render; the words go in once it is there.
    setTimeout(() => insertIntoComposer({ ...(request.text ? { text: request.text } : {}), context }), 0)
  }
  const sessionTitle = (id: string) => sessions.find(session => session.id === id)?.title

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
      if (mode === 'projects' && projectRoute.id === project.id) select(undefined)
      return true
    } catch (reason) {
      void noticeDialog('Something went wrong', errorText(reason))
      return false
    }
  }

  const handleSessionCreated = useCallback((session: SessionSummary) => {
    setSessions(list => [session, ...list.filter(s => s.id !== session.id)])
    select(session.id)
  }, [select])
  const handleSessionDeleted = useCallback((id: string) => {
    setSessions(list => list.filter(s => s.id !== id))
    select(undefined)
  }, [select])
  const handleOpenSettings = useCallback(() => setDialog('settings'), [])
  const handleOpenSubagent = useCallback((id: string, label: string) => setWorkbench(current => openDoc(current, { kind: 'subagent', id, label })), [setWorkbench])
  const handleOpenFile = useCallback((path: string) => setWorkbench(current => openDoc(current, { kind: 'preview', path })), [setWorkbench])
  const handleOpenChange = useCallback((path: string) => setWorkbench(current => openTool(current, 'changes', path)), [setWorkbench])
  const handleOpenPullRequest = useCallback(() => setWorkbench(current => openTool(current, 'pull')), [setWorkbench])
  const handleToggleWorkbench = useCallback(() => setWorkbench(toggle), [setWorkbench])
  const handleTemporaryChat = useCallback(() => setWorkbench(current => openSideChat(current)), [setWorkbench])
  const handleAside = useCallback((question: string, session?: { id: string; title: string }) => {
    setWorkbench(current => openSideChat(current, { question, ...(session ? { session } : {}) }))
  }, [setWorkbench])
  const handleToggleSidebar = useCallback(() => setSidebarOpen(open => !open), [])
  const handleAddWorkspace = useCallback(() => setDialog('workspace'), [])
  const handleRemoveWorkspace = useCallback((path: string) => { void removeWorkspace(path) }, [removeWorkspace])
  const handleOpenArtifactFull = useCallback((id: string) => openArtifactFull(id), [openArtifactFull])
  const workbenchProject = useMemo<WorkbenchProject | undefined>(
    () => (activeProject ? { tabs: projectTabs, slot: setProjectSlot } : undefined),
    [activeProject, projectTabs],
  )
  const homeNode = useMemo(() => (
    <>
      <div className="home-where">
        <FolderPicker
          workspace={workspace}
          workspaces={workspaces ?? NO_WORKSPACES}
          defaultWorkspace={defaultWorkspace}
          sources={sources}
          onChoose={chooseWorkspace}
          onAdd={handleAddWorkspace}
          onRemove={handleRemoveWorkspace}
        />
      </div>
      <PullRequestList workspace={workspace} />
      <HomeLists items={workItems} onOpen={openItem} />
    </>
  ), [workspace, workspaces, defaultWorkspace, sources, chooseWorkspace, handleAddWorkspace, handleRemoveWorkspace, workItems, openItem])
  const workspaceLabel = useMemo(() => {
    if (workspace === defaultWorkspace) return ''
    const base = folderName(parseWorkspace(workspace).path)
    const src = sourceOf(sources, workspace)
    return src ? `${base} · ${src.server.label}` : base
  }, [workspace, defaultWorkspace, sources])

  // --- render -----------------------------------------------------------------

  if (fatal && !workspaces) {
    return (
      <div className="splash">
        <span className="brand-mark large" aria-hidden />
        <h1>Can't reach the tnega server</h1>
        <p className="muted">{fatal}</p>
        <p className="muted small">Start it with <code>pnpm tnega web</code>, then reload this page.</p>
        <div className="splash-actions">
          <button type="button" className="button primary" onClick={() => location.reload()}>Reload</button>
        </div>
      </div>
    )
  }

  if (!workspaces) {
    return (
      <div className="splash" role="status" aria-label="Loading">
        <span className="brand-mark large pulse" aria-hidden />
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
        lists={work.lists}
        workspace={workspace || undefined}
        kind={agentType}
        onKindChange={setAgentType}
        view={sidebarView}
        onHome={() => select(undefined)}
        onArtifacts={openArtifacts}
        onNewTask={() => select(undefined)}
        onSearch={() => setSearching(true)}
        onSelectSession={(path, id) => { enterWorkspace(path); select(id) }}
        onSelectProject={(path, id, threadId) => { enterWorkspace(path); openProject(id, threadId) }}
        onNewProject={() => setNewProject(true)}
        onForkSession={(path, id) => void forkSession(path, id)}
        onDeleteSession={deleteSession}
        onDeleteSessions={deleteSessions}
        onArchiveProject={archiveProject}
        onDeleteProject={deleteProject}
        onRefresh={() => { work.refresh(); reloadSources() }}
        onOpenSettings={() => setDialog('settings')}
        onPrefetchSettings={() => { void SettingsDialogLoader.prefetch() }}
        onCollapse={() => setSidebarOpen(false)}
        sources={sources}
        onOpenServers={() => { setSettingsSection('servers'); setDialog('settings') }}
      />

      <HostContext.Provider value={viewHost}>
      {workspace && inProject && (projectRoute.id
        ? (
          <Suspense fallback={PROJECT_LOADING}>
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
                select(undefined)
              }}
              onChanged={refreshProjects}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={handleToggleSidebar}
              workbench={workbench}
              onWorkbench={setWorkbench}
              panelSlot={projectSlot}
              onPanelTabs={setProjectTabs}
              onOpenSkies={openSkies}
              titleSlot={titleSlot}
            />
          </Suspense>
        )
        : null)}

      {inProject && workspace ? null : workspace && skiesOpen
        ? (
          <Suspense fallback={SKIES_LOADING}>
            <SkiesPage
              workspace={workspace}
              projects={projects}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={handleToggleSidebar}
              onOpenProject={(id, threadId) => {
                openProject(id, threadId)
                setWorkbench(current => ({ ...current, open: true }))
              }}
            />
          </Suspense>
        )
        : workspace && artifactRoute?.kind === 'all'
        ? (
          <Suspense fallback={ARTIFACTS_LOADING}>
            <ArtifactsPage
              workspaces={workspaces ?? NO_WORKSPACES}
              folderName={path => folderName(parseWorkspace(path).path)}
              taskTitle={(path, id) => (path === workspace ? sessionTitle(id) : undefined)}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={handleToggleSidebar}
              onOpen={(path, id) => { enterWorkspace(path); openArtifactFull(id, 'all') }}
            />
          </Suspense>
        )
        : workspace && artifactRoute?.kind === 'one'
        ? (
          <Suspense fallback={ARTIFACT_LOADING}>
            <ArtifactFull
              key={`${workspace}\n${artifactRoute.id}`}
              workspace={workspace}
              id={artifactRoute.id}
              taskTitle={sessionTitle}
              sidebarOpen={sidebarOpen}
              onToggleSidebar={handleToggleSidebar}
              onBack={closeArtifact}
              onOpenTask={id => select(id)}
              onAsk={askForChange}
            />
          </Suspense>
        )
        : workspace
        ? (
          <Conversation
            onConfigSaved={setViewConfig}
            workspace={workspace}
            workspaceLabel={workspaceLabel}
            sessionId={selectedId}
            config={viewConfig}
            draftSettings={draftSettings}
            onDraftSettingsChange={updateDraft}
            onSessionCreated={handleSessionCreated}
            onSessionsChanged={refreshSessions}
            onSessionDeleted={handleSessionDeleted}
            home={homeNode}
            onOpenSettings={handleOpenSettings}
            onOpenSubagent={handleOpenSubagent}
            onOpenFile={handleOpenFile}
            onOpenArtifact={openArtifact}
            onOpenPath={openPath}
            onOpenChange={handleOpenChange}
            onOpenPullRequest={handleOpenPullRequest}
            {...(browserReady && !onServer ? { onBrowserActivity: showBrowser } : {})}
            onToggleWorkbench={handleToggleWorkbench}
            onTemporaryChat={handleTemporaryChat}
            onAside={handleAside}
            workbenchOpen={workbench.open}
            changeCount={changeCount}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={handleToggleSidebar}
            titleSlot={titleSlot}
          />
        )
        : (
          <main className="welcome">
            <WelcomeUmbrella />
            <h1>Welcome to tnega</h1>
            <p>Pick a folder for the agent to work in. You can switch between workspaces at any time.</p>
            <button type="button" className="button primary large" onClick={handleAddWorkspace}>
              Open a folder
            </button>
          </main>
        )}

      {workbenchShown && workspace && (
        <Suspense fallback={workbenchOpen ? WORKBENCH_LOADING : null}>
          <Workbench
            key={workspace}
            open={workbenchOpen}
            workspace={workspace}
            state={workbench}
            onChange={setWorkbench}
            onClose={handleToggleWorkbench}
            width={workbenchWidth}
            onResize={resizeWorkbench}
            onResizePreview={previewWorkbenchWidth}
            browser={browserReady && !onServer}
            changeCount={changeCount}
            onChangeCount={setChangeCount}
            project={workbenchProject}
            titleSlot={setTitleBar}
            sessionId={mode === 'sessions' ? selectedId : undefined}
            session={openSession}
            onOpenArtifactFull={handleOpenArtifactFull}
          />
        </Suspense>
      )}

      {newProject && workspace && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
      </HostContext.Provider>
      <UpdatingOverlay updates={updates} />
      {searching && (
        <SearchWindow
          lists={work.lists}
          onClose={() => setSearching(false)}
          onOpen={openItem}
          onNewTask={text => {
            select(undefined)
            // The new task's composer mounts with this render; the words go in once it is there.
            setTimeout(() => insertIntoComposer({ text }), 0)
          }}
        />
      )}
      {dialog === 'settings' && (
        <Suspense fallback={null}>
          <SettingsDialog config={config} workspace={workspace} sessionId={mode === 'sessions' ? selectedId : undefined} updates={updates} theme={theme} onThemeChange={setTheme} display={display} onDisplayChange={setDisplay} onClose={() => { setDialog(undefined); setSettingsSection(undefined) }} onSaved={setConfig} initialSection={settingsSection} onServersChanged={reloadSources} {...(source && onServer ? { serverName: source.server.label } : {})} onOpenSession={session => {
            setDialog(undefined)
            if (session.kind === 'thread' && session.projectId) openProject(session.projectId, session.threadId)
            else select(session.id)
          }} />
        </Suspense>
      )}
      {dialog === 'workspace' && (
        <Suspense fallback={null}>
          <WorkspaceDialog
            onClose={() => setDialog(undefined)}
            onAdded={(path, all) => {
              setWorkspaces(all)
              chooseWorkspace(path)
            }}
          />
        </Suspense>
      )}
    </div>
    </FileActionsContext.Provider>
  )
}
