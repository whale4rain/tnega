import { X } from 'lucide-react'
import { Fragment, memo, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { lazyWithPrefetch, scheduleIdle } from '../../lib/hooks'
import { useMediaQuery } from '../../lib/panels'
import { useSwipeClose } from '../../lib/swipe'
import { SHEET_QUERY } from '../Menu'
import { useHost } from '../../lib/host'
import { fileName } from '../../lib/office'
import { revealInRail } from '../../lib/rail'
import { BOARD_KEY, closeDoc, isProjectKey, isTool, openDoc, openTool, projectTabKey, select, type DocTab, type ProjectTabId, type ToolId, type WorkbenchState } from '../../lib/workbench'
import { PreviewView } from '../preview/FilePreview'
import { useOverview } from '../../lib/run-overview'
import { OverviewView } from './OverviewView'
import type { SideSession } from './SideChatView'

const SideChatLoader = lazyWithPrefetch(() => import('./SideChatView').then(m => m.SideChatView))
const BrowserLoader = lazyWithPrefetch(() => import('./BrowserView').then(m => m.BrowserView))
const ChangesLoader = lazyWithPrefetch(() => import('./ChangesView').then(m => m.ChangesView))
const ContextLoader = lazyWithPrefetch(() => import('./ContextView').then(m => m.ContextView))
const FilesLoader = lazyWithPrefetch(() => import('./FilesView').then(m => m.FilesView))
const PullRequestLoader = lazyWithPrefetch(() => import('../github/PullRequestView').then(m => m.PullRequestView))
const ArtifactPanelLoader = lazyWithPrefetch(() => import('../artifacts/ArtifactPanel').then(m => m.ArtifactPanel))
const MemoryLoader = lazyWithPrefetch(() => import('../memory/MemoryView').then(m => m.MemoryView))
const SubagentLoader = lazyWithPrefetch(() => import('./SubagentView').then(m => m.SubagentView))
const TerminalLoader = lazyWithPrefetch(() => import('./TerminalView').then(m => m.TerminalView))

const SideChatView = SideChatLoader.Component
const BrowserView = BrowserLoader.Component
const ChangesView = ChangesLoader.Component
const ContextView = ContextLoader.Component
const FilesView = FilesLoader.Component
const PullRequestView = PullRequestLoader.Component
const ArtifactPanel = ArtifactPanelLoader.Component
const MemoryView = MemoryLoader.Component
const SubagentView = SubagentLoader.Component
const TerminalView = TerminalLoader.Component

const PREFETCH_TOOL: Partial<Record<ToolId, () => Promise<unknown>>> = {
  files: FilesLoader.prefetch,
  changes: ChangesLoader.prefetch,
  pull: PullRequestLoader.prefetch,
  terminal: TerminalLoader.prefetch,
  browser: BrowserLoader.prefetch,
  memory: MemoryLoader.prefetch,
  context: ContextLoader.prefetch,
}

const MOD = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'
const TAB_LOADING: Record<'changes' | 'files' | 'terminal' | 'browser' | 'context' | 'memory' | 'pull' | 'artifact' | 'sidechat' | 'helper', ReactNode> = {
  changes: <div className="panel-loading" data-label="Preparing diff…" aria-busy="true" />,
  files: <div className="panel-loading" data-label="Loading files…" aria-busy="true" />,
  terminal: <div className="panel-loading" data-label="Opening terminal…" aria-busy="true" />,
  browser: <div className="panel-loading" data-label="Loading browser…" aria-busy="true" />,
  context: <div className="panel-loading" data-label="Loading context…" aria-busy="true" />,
  memory: <div className="panel-loading" data-label="Loading memory…" aria-busy="true" />,
  pull: <div className="panel-loading" data-label="Loading pull request…" aria-busy="true" />,
  artifact: <div className="panel-loading" data-label="Loading artifact…" aria-busy="true" />,
  sidechat: <div className="panel-loading" data-label="Opening side chat…" aria-busy="true" />,
  helper: <div className="panel-loading" data-label="Opening helper…" aria-busy="true" />,
}
const DEFAULT_PANEL_LOADING = <div className="panel-loading" data-label="Loading panel…" aria-busy="true" />

const PROJECT_META: Record<ProjectTabId, { label: string; hint: string }> = {
  board: { label: 'Overview', hint: 'Every thread at a glance' },
  library: { label: 'Library', hint: 'Files you added and outputs threads made' },
  routines: { label: 'Routines', hint: 'Recurring work on a schedule' },
}

/** What a project contributes to the panel: its tabs, and where it renders them. */
export interface WorkbenchProject {
  tabs: Array<{ tab: ProjectTabId; badge?: number; attention?: boolean }>
  /** The element the project view portals its active tab into. */
  slot: (element: HTMLDivElement | null) => void
}

/** Narrowest and widest the panel may be dragged, in CSS pixels. */
export const WORKBENCH_MIN_WIDTH = 320
export const WORKBENCH_MAX_SHARE = 0.5

const TOOL_META: Record<ToolId, { label: string; hint: string }> = {
  overview: { label: 'Overview', hint: 'Plan, what it made, helpers and problems' },
  files: { label: 'Files', hint: 'Browse and edit workspace files' },
  changes: { label: 'Changes', hint: 'What changed since the last commit' },
  pull: { label: 'Pull request', hint: 'This task’s pull request: checks, review and merge' },
  terminal: { label: 'Terminal', hint: `Your shell in this workspace (${MOD}\`)` },
  browser: { label: 'Browser', hint: 'The agent’s browser' },
  memory: { label: 'Memory', hint: 'What tnega remembers here and about you' },
  context: { label: 'Context', hint: 'What this session’s context is made of' },
}

/**
 * The Workbench: one panel for what you and the agent work on. A tab rail on
 * top (tools, then documents opened from the conversation), and below it each
 * view in the same shape — a toolbar row, then the content in a rounded card.
 *
 * Files, Changes and Terminal stay mounted once visited, so unsaved edits,
 * selections and shells survive switching tabs. The panel itself stays mounted
 * while folded away (`open` false), so closing and reopening it slides instead
 * of reloading. The browser unmounts when hidden or folded, which also takes the
 * desktop app's native page view off screen.
 */
export const Workbench = memo(function Workbench({
  open = true,
  workspace,
  state,
  onChange,
  onClose,
  width,
  onResize,
  onResizePreview,
  browser,
  onChangeCount,
  project,
  titleSlot,
  sessionId,
  session,
  onOpenArtifactFull,
}: {
  /** False while folded away: the panel keeps its content but shows nothing and takes no focus. */
  open?: boolean
  workspace: string
  state: WorkbenchState
  onChange: (update: (state: WorkbenchState) => WorkbenchState) => void
  onClose: () => void
  width: number | undefined
  onResize: (width: number) => void
  /** Live drag width preview, written straight to CSS without re-rendering React state. */
  onResizePreview?: ((width: number) => void) | undefined
  browser: boolean
  /** Kept for callers; panel tabs show no counts (docs/design/app.md, "Side panel"). */
  changeCount?: number | undefined
  onChangeCount: (count: number) => void
  /** Present on a project screen: its tabs lead the rail. */
  project?: WorkbenchProject | undefined
  /** Receives the desktop title-bar row, where the conversation's header actions go. */
  titleSlot?: ((element: HTMLDivElement | null) => void) | undefined
  /** The open session, for the Context tool. */
  sessionId?: string | undefined
  /** The open session with its title, offered to the temporary chat. */
  session?: SideSession | undefined
  /** Fill the main area with an artifact (its tab's Open full). */
  onOpenArtifactFull?: ((id: string) => void) | undefined
}) {
  const [visited, setVisited] = useState<ReadonlySet<ToolId>>(() => new Set(isTool(state.active) ? [state.active] : []))
  // Outside a project its tabs do not exist; show the first tool instead.
  // A terminal only where the host offers one to this person: not to a member on a server, nor where the work runs in a box.
  const terminal = useHost().features.terminal !== false
  // The Pull request tab exists while the open task has one (docs/design/app.md, "GitHub").
  const overview = useOverview()
  const pullUrl = !project && sessionId && overview?.key === `${workspace}\n${sessionId}` ? overview.pullRequest : undefined
  const active = !project && isProjectKey(state.active) ? 'overview'
    : state.active === 'pull' && !pullUrl ? (project ? BOARD_KEY : 'overview')
    : project && (state.active === 'context' || state.active === 'overview') ? BOARD_KEY
    : !terminal && state.active === 'terminal' ? (project ? BOARD_KEY : 'files')
    : state.active
  const projectDocs = project ? state.docs.filter(doc => doc.kind === 'artifact' || doc.kind === 'thread' || doc.kind === 'exchange' || doc.kind === 'settings') : []
  // An artifact's tab sits right after Changes (docs/design/app.md, "Artifacts").
  const libraryDocs = state.docs.filter(doc => doc.kind === 'library')
  const otherDocs = state.docs.filter(doc => doc.kind === 'preview' || doc.kind === 'subagent' || doc.kind === 'sidechat')
  const sideChat = state.docs.find(item => item.kind === 'sidechat')
  if (isTool(active) && !visited.has(active)) setVisited(new Set([...visited, active]))
  // Overview and Context belong to a session; a project screen has its own panels instead. Context has
  // no tab of its own: the meter at the foot of Overview opens it.
  const tools = (['overview', 'changes', 'pull', 'files', 'terminal', 'browser', 'memory'] as const).filter(tool => (tool !== 'browser' || browser) && (tool !== 'overview' || !project) && (tool !== 'terminal' || terminal) && (tool !== 'pull' || pullUrl !== undefined))
  const keep = (tool: ToolId, view: ReactNode, fallback: ReactNode = DEFAULT_PANEL_LOADING) => (visited.has(tool) || active === tool) && (
    <div className="wb-pane" hidden={active !== tool} key={tool}>
      <Suspense fallback={fallback}>{view}</Suspense>
    </div>
  )
  // Prefetch lightweight tab chunks once the panel opens on idle so switching tabs
  // avoids Suspense's ~300ms fallback throttle. Keep Terminal (@xterm/*) deferred
  // until hover, focus, or click.
  useEffect(() => {
    if (!open) return
    return scheduleIdle(() => {
      void ChangesLoader.prefetch()
      void FilesLoader.prefetch()
      void MemoryLoader.prefetch()
      if (!project) void ContextLoader.prefetch()
      if (browser) void BrowserLoader.prefetch()
      if (pullUrl) void PullRequestLoader.prefetch()
    }, 800, 120)
  }, [open, project, browser, pullUrl])
  const doc = state.docs.find(item => item.key === active)
  // The rail scrolls without a scrollbar, so bring the selected tab into view. Only the rail scrolls:
  // `scrollIntoView` would also scroll the app frame, and while the panel is folded past the window
  // edge that shifts the whole layout sideways.
  const rail = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const strip = rail.current
    const tab = strip?.querySelector('[aria-selected="true"]')
    if (strip && tab) revealInRail(strip, tab)
  }, [active, state.docs.length])

  // On a phone the Workbench is a sheet from the bottom: drag it down by its handle or tabs to close.
  const panel = useRef<HTMLElement>(null)
  const sheet = useMediaQuery(SHEET_QUERY)
  useSwipeClose(panel, { direction: 'down', zone: 64, enabled: open && sheet, onClose })
  return (
    <aside ref={panel} className={`workbench${open ? '' : ' is-closed'}`} aria-label="Workbench" aria-hidden={!open || undefined} inert={!open}>
      <ResizeHandle onResize={onResize} onResizePreview={onResizePreview} />
      {/* Desktop only (CSS): the title-bar row beside the native window controls. The view on the left
          portals its header actions here, so they sit next to – ☐ ✕ and the tabs get the row below.
          The actions are pinned to the window, not the panel, so they stay put while it slides. */}
      <div className="wb-titlebar"><div className="wb-titlebar-actions" ref={titleSlot} /></div>
      {/* The panel itself: a rounded card inset from the window edges, so it reads as its own surface. */}
      <div className="wb-frame">
      <div className="wb-header">
      <div className="wb-rail" ref={rail} role="tablist" aria-label="Workbench" onWheel={event => {
        if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY
      }}>
        {project?.tabs.map(({ tab, attention }) => {
          const meta = PROJECT_META[tab]
          const key = projectTabKey(tab)
          return (
            <ToolTab
              key={key}
              label={meta.label}
              hint={meta.hint}
              active={active === key}
              attention={attention}
              onSelect={() => onChange(current => select(current, key))}
            />
          )
        })}
        {projectDocs.map(item => <DocTabButton key={item.key} doc={item} active={active === item.key} onSelect={() => onChange(current => select(current, item.key))} onClose={() => onChange(current => closeDoc(current, item.key, BOARD_KEY))} />)}
        {project && <span className="wb-rail-divider" aria-hidden />}
        {tools.map(tool => {
          const meta = TOOL_META[tool]
          const prefetch = PREFETCH_TOOL[tool]
          return (
            <Fragment key={tool}>
              <ToolTab
                label={meta.label}
                hint={meta.hint}
                active={active === tool || (tool === 'overview' && active === 'context')}
                onPrefetch={prefetch ? () => { void prefetch() } : undefined}
                onSelect={() => onChange(current => select(current, tool))}
              />
              {tool === 'changes' && libraryDocs.map(item => <DocTabButton key={item.key} doc={item} active={active === item.key} onSelect={() => onChange(current => select(current, item.key))} onClose={() => onChange(current => closeDoc(current, item.key, 'changes'))} />)}
            </Fragment>
          )
        })}
        {otherDocs.length > 0 && <span className="wb-rail-divider" aria-hidden />}
        {otherDocs.map(item => <DocTabButton key={item.key} doc={item} active={active === item.key} onSelect={() => onChange(current => select(current, item.key))} onClose={() => onChange(current => closeDoc(current, item.key))} />)}
        <span className="wb-rail-fill" />
      </div>
        <button type="button" className="icon-button small" aria-label="Close workbench" title={`Close (${MOD}J)`} onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="wb-body">
        {project && <div className="wb-pane" ref={project.slot} hidden={!isProjectKey(active)} />}
        {!project && keep('overview', (
          <OverviewView
            workspace={workspace}
            sessionId={sessionId}
            visible={open && active === 'overview'}
            onOpenChanges={() => onChange(current => select(current, 'changes'))}
            onOpenFile={path => onChange(current => openDoc(current, { kind: 'preview', path }))}
            onOpenHelper={(id, label) => onChange(current => openDoc(current, { kind: 'subagent', id, label }))}
            onOpenContext={() => onChange(current => select(current, 'context'))}
          />
        ))}
        {pullUrl && keep('pull', <PullRequestView key={`${workspace}\n${pullUrl}`} workspace={workspace} url={pullUrl} visible={open && active === 'pull'} draft={overview?.review} />, TAB_LOADING.pull)}
        {keep('files', <FilesView workspace={workspace} focus={state.focus} onPreview={path => onChange(current => openDoc(current, { kind: 'preview', path }))} />, TAB_LOADING.files)}
        {keep('changes', <ChangesView workspace={workspace} visible={open && active === 'changes'} focus={state.focus} onCount={onChangeCount} onOpenInFiles={path => onChange(current => openTool(current, 'files', path))} onPreview={path => onChange(current => openDoc(current, { kind: 'preview', path }))} />, TAB_LOADING.changes)}
        {terminal && keep('terminal', <TerminalView workspace={workspace} visible={open && active === 'terminal'} />, TAB_LOADING.terminal)}
        {keep('memory', <MemoryView workspace={workspace} visible={open && active === 'memory'} />, TAB_LOADING.memory)}
        {open && active === 'browser' && browser && (
          <div className="wb-pane"><Suspense fallback={TAB_LOADING.browser}><BrowserView width={width} /></Suspense></div>
        )}
        {active === 'context' && !project && (
          <div className="wb-pane">
            <button type="button" className="text-button wb-back" onClick={() => onChange(current => select(current, 'overview'))}>Back to Overview</button>
            <Suspense fallback={TAB_LOADING.context}><ContextView workspace={workspace} sessionId={sessionId} visible={open} /></Suspense>
          </div>
        )}
        {/* Mounted while its tab exists, so the chat survives switching tabs; closing the tab ends it. */}
        {sideChat?.kind === 'sidechat' && (
          <div className="wb-pane" hidden={active !== sideChat.key}>
            <Suspense fallback={TAB_LOADING.sidechat}>
              <SideChatView workspace={workspace} ask={sideChat.ask} current={session} visible={open && active === sideChat.key} />
            </Suspense>
          </div>
        )}
        {libraryDocs.map(item => item.kind === 'library' && (
          <div className="wb-pane" key={item.key} hidden={active !== item.key}>
            <Suspense fallback={TAB_LOADING.artifact}>
              <ArtifactPanel workspace={workspace} id={item.id} visible={open && active === item.key} {...(onOpenArtifactFull ? { onOpenFull: () => onOpenArtifactFull(item.id) } : {})} />
            </Suspense>
          </div>
        ))}
        {doc?.kind === 'preview' && <div className="wb-pane" key={doc.key}><PreviewView workspace={workspace} path={doc.path} /></div>}
        {doc?.kind === 'subagent' && (
          <div className="wb-pane" key={doc.key}>
            <Suspense fallback={TAB_LOADING.helper}>
              <SubagentView workspace={workspace} id={doc.id} label={doc.label} onOpenSubagent={(id, label) => onChange(current => openDoc(current, { kind: 'subagent', id, label }))} />
            </Suspense>
          </div>
        )}
      </div>
      </div>
    </aside>
  )
})

/**
 * A panel tab is its word, underlined while open (docs/design/app.md, "Side panel"): no icon, no
 * pill and no count, so tabs never look like buttons. Something waiting on you adds a rust dot.
 */
function ToolTab({ label, hint, active, attention, onPrefetch, onSelect }: {
  label: string
  hint: string
  active: boolean
  attention?: boolean | undefined
  onPrefetch?: (() => void) | undefined
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-label={attention ? `${label}, needs you` : label}
      aria-selected={active}
      className={`wb-tab${active ? ' active' : ''}${attention ? ' needs-you' : ''}`}
      title={attention ? `${hint}: something waits on you` : hint}
      onPointerEnter={onPrefetch}
      onFocus={onPrefetch}
      onClick={onSelect}
    >
      <span className="wb-tab-label">{label}</span>
      {attention && <span className="signal signal-you" aria-hidden><span className="signal-dot" /></span>}
    </button>
  )
}

function DocTabButton({ doc, active, onSelect, onClose }: { doc: DocTab; active: boolean; onSelect: () => void; onClose: () => void }) {
  const label = doc.kind === 'preview' ? fileName(doc.path) : doc.label
  const title = doc.kind === 'preview' ? doc.path : doc.kind === 'subagent' ? `Subagent ${doc.label}` : doc.kind === 'thread' ? `Thread ${doc.label}` : doc.label
  return (
    <div className={`wb-tab doc${active ? ' active' : ''}`} role="tab" aria-selected={active} title={title}>
      <button type="button" className="wb-tab-main" onClick={onSelect}>
        <span className="wb-tab-label">{label}</span>
      </button>
      <button type="button" className="wb-tab-close" aria-label={`Close ${label}`} onClick={onClose}>
        <X size={12} />
      </button>
    </div>
  )
}

function ResizeHandle({ onResize, onResizePreview }: { onResize: (width: number) => void; onResizePreview?: ((width: number) => void) | undefined }) {
  const [dragging, setDragging] = useState(false)
  const pendingWidth = useRef<number | undefined>(undefined)
  const commit = () => {
    setDragging(false)
    const width = pendingWidth.current
    pendingWidth.current = undefined
    if (width !== undefined) onResize(width)
  }
  return (
    <div
      className={`wb-resize${dragging ? ' is-dragging' : ''}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize workbench"
      onPointerDown={event => {
        event.preventDefault()
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragging(true)
      }}
      onPointerMove={event => {
        if (!dragging) return
        const max = window.innerWidth * WORKBENCH_MAX_SHARE
        // Below 640 px half the window is narrower than the minimum; the minimum wins there.
        const next = Math.round(Math.max(WORKBENCH_MIN_WIDTH, Math.min(max, window.innerWidth - event.clientX)))
        pendingWidth.current = next
        if (onResizePreview) onResizePreview(next)
        else onResize(next)
      }}
      onPointerUp={event => {
        event.currentTarget.releasePointerCapture(event.pointerId)
        commit()
      }}
      // The window can lose the pointer mid-drag (focus change, a native dialog): never leave the line stuck on.
      onLostPointerCapture={commit}
      onPointerCancel={commit}
    />
  )
}
