import { BookOpen, Bot, CalendarClock, FileText, FolderTree, Gauge, GitCompareArrows, Globe, KanbanSquare, MessageCircleDashed, MessagesSquare, Settings2, SquareTerminal, X, type LucideIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useMediaQuery } from '../../lib/panels'
import { useSwipeClose } from '../../lib/swipe'
import { SHEET_QUERY } from '../Menu'
import { useHost } from '../../lib/host'
import { fileName } from '../../lib/office'
import { revealInRail } from '../../lib/rail'
import { BOARD_KEY, closeDoc, isProjectKey, isTool, openDoc, openTool, projectTabKey, select, type DocTab, type ProjectTabId, type ToolId, type WorkbenchState } from '../../lib/workbench'
import { PenMark } from '../PenMark'
import { PreviewView } from '../preview/FilePreview'
import { SideChatView, type SideSession } from './SideChatView'
import { BrowserView } from './BrowserView'
import { ChangesView } from './ChangesView'
import { ContextView } from './ContextView'
import { FilesView } from './FilesView'
import { SubagentView } from './SubagentView'
import { TerminalView } from './TerminalView'

const PROJECT_META: Record<ProjectTabId, { label: string; icon: LucideIcon; hint: string }> = {
  board: { label: 'Board', icon: KanbanSquare, hint: 'Every thread at a glance' },
  library: { label: 'Library', icon: BookOpen, hint: 'Files you added and outputs threads made' },
  routines: { label: 'Routines', icon: CalendarClock, hint: 'Recurring work on a schedule' },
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

const TOOL_META: Record<ToolId, { label: string; icon: LucideIcon; hint: string }> = {
  files: { label: 'Files', icon: FolderTree, hint: 'Browse and edit workspace files' },
  changes: { label: 'Changes', icon: GitCompareArrows, hint: 'What changed since the last commit' },
  terminal: { label: 'Terminal', icon: SquareTerminal, hint: 'Your shell in this workspace (Ctrl+`)' },
  browser: { label: 'Browser', icon: Globe, hint: 'The agent’s browser' },
  context: { label: 'Context', icon: Gauge, hint: 'What this session’s context is made of' },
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
export function Workbench({
  open = true,
  workspace,
  state,
  onChange,
  onClose,
  width,
  onResize,
  browser,
  changeCount,
  onChangeCount,
  project,
  titleSlot,
  sessionId,
  session,
}: {
  /** False while folded away: the panel keeps its content but shows nothing and takes no focus. */
  open?: boolean
  workspace: string
  state: WorkbenchState
  onChange: (update: (state: WorkbenchState) => WorkbenchState) => void
  onClose: () => void
  width: number | undefined
  onResize: (width: number) => void
  browser: boolean
  changeCount: number | undefined
  onChangeCount: (count: number) => void
  /** Present on a project screen: its tabs lead the rail. */
  project?: WorkbenchProject | undefined
  /** Receives the desktop title-bar row, where the conversation's header actions go. */
  titleSlot?: ((element: HTMLDivElement | null) => void) | undefined
  /** The open session, for the Context tool. */
  sessionId?: string | undefined
  /** The open session with its title, offered to the temporary chat. */
  session?: SideSession | undefined
}) {
  const [visited, setVisited] = useState<ReadonlySet<ToolId>>(() => new Set(isTool(state.active) ? [state.active] : []))
  // Outside a project its tabs do not exist; show the first tool instead.
  // A terminal only where the host offers one to this person: not to a member on a server, nor where the work runs in a box.
  const terminal = useHost().features.terminal !== false
  const active = !project && isProjectKey(state.active) ? 'files'
    : project && state.active === 'context' ? BOARD_KEY
    : !terminal && state.active === 'terminal' ? (project ? BOARD_KEY : 'files')
    : state.active
  const projectDocs = project ? state.docs.filter(doc => doc.kind === 'artifact' || doc.kind === 'thread' || doc.kind === 'exchange' || doc.kind === 'settings') : []
  const otherDocs = state.docs.filter(doc => doc.kind === 'preview' || doc.kind === 'subagent' || doc.kind === 'sidechat')
  const sideChat = state.docs.find(item => item.kind === 'sidechat')
  if (isTool(active) && !visited.has(active)) setVisited(new Set([...visited, active]))
  // Context belongs to a session; a project screen has its own panels instead.
  const tools = (['files', 'changes', 'terminal', 'browser', 'context'] as const).filter(tool => (tool !== 'browser' || browser) && (tool !== 'context' || !project) && (tool !== 'terminal' || terminal))
  const keep = (tool: ToolId, view: ReactNode) => (visited.has(tool) || active === tool) && (
    <div className="wb-pane" hidden={active !== tool} key={tool}>{view}</div>
  )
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
      <ResizeHandle onResize={onResize} />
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
        {project?.tabs.map(({ tab, badge, attention }) => {
          const meta = PROJECT_META[tab]
          const key = projectTabKey(tab)
          return (
            <ToolTab
              key={key}
              label={meta.label}
              hint={meta.hint}
              icon={meta.icon}
              shape={PILL_TABS.has(tab) ? 'pill' : 'round'}
              active={active === key}
              count={badge}
              attention={attention}
              onSelect={() => onChange(current => select(current, key))}
            />
          )
        })}
        {projectDocs.map(item => <DocTabButton key={item.key} doc={item} active={active === item.key} onSelect={() => onChange(current => select(current, item.key))} onClose={() => onChange(current => closeDoc(current, item.key, BOARD_KEY))} />)}
        {project && <span className="wb-rail-divider" aria-hidden />}
        {tools.map(tool => {
          const meta = TOOL_META[tool]
          return (
            <ToolTab
              key={tool}
              label={meta.label}
              hint={meta.hint}
              icon={meta.icon}
              shape={PILL_TABS.has(tool) ? 'pill' : 'round'}
              active={active === tool}
              count={tool === 'changes' ? changeCount : undefined}
              onSelect={() => onChange(current => select(current, tool))}
            />
          )
        })}
        {otherDocs.length > 0 && <span className="wb-rail-divider" aria-hidden />}
        {otherDocs.map(item => <DocTabButton key={item.key} doc={item} active={active === item.key} onSelect={() => onChange(current => select(current, item.key))} onClose={() => onChange(current => closeDoc(current, item.key))} />)}
        <span className="wb-rail-fill" />
      </div>
        <button type="button" className="icon-button small" aria-label="Close workbench" title="Close (Ctrl+J)" onClick={onClose}>
          <X size={14} />
        </button>
      </div>
      <div className="wb-body">
        {project && <div className="wb-pane" ref={project.slot} hidden={!isProjectKey(active)} />}
        {keep('files', <FilesView workspace={workspace} focus={state.focus} onPreview={path => onChange(current => openDoc(current, { kind: 'preview', path }))} />)}
        {keep('changes', <ChangesView workspace={workspace} visible={open && active === 'changes'} focus={state.focus} onCount={onChangeCount} onOpenInFiles={path => onChange(current => openTool(current, 'files', path))} onPreview={path => onChange(current => openDoc(current, { kind: 'preview', path }))} />)}
        {terminal && keep('terminal', <TerminalView workspace={workspace} visible={open && active === 'terminal'} />)}
        {open && active === 'browser' && browser && <div className="wb-pane"><BrowserView width={width} /></div>}
        {active === 'context' && !project && <div className="wb-pane"><ContextView workspace={workspace} sessionId={sessionId} visible={open} /></div>}
        {/* Mounted while its tab exists, so the chat survives switching tabs; closing the tab ends it. */}
        {sideChat?.kind === 'sidechat' && (
          <div className="wb-pane" hidden={active !== sideChat.key}>
            <SideChatView workspace={workspace} ask={sideChat.ask} current={session} visible={open && active === sideChat.key} />
          </div>
        )}
        {doc?.kind === 'preview' && <div className="wb-pane" key={doc.key}><PreviewView workspace={workspace} path={doc.path} /></div>}
        {doc?.kind === 'subagent' && (
          <div className="wb-pane" key={doc.key}>
            <SubagentView workspace={workspace} id={doc.id} label={doc.label} onOpenSubagent={(id, label) => onChange(current => openDoc(current, { kind: 'subagent', id, label }))} />
          </div>
        )}
      </div>
      </div>
    </aside>
  )
}

/**
 * Tools you use often are pills with a word; the rest are round icon buttons with the name in the
 * tooltip and accessible label (umbrella/work.md, Tabs).
 */
const PILL_TABS: ReadonlySet<ToolId | ProjectTabId> = new Set<ToolId | ProjectTabId>(['board', 'files', 'changes'])

/**
 * A tool tab. The open tab is a white pill in 600; the others are plain --text-2. A count is a
 * plain number beside the word, never a coloured badge; something waiting on you adds the `you` mark.
 */
function ToolTab({ label, hint, icon: Icon, shape, active, count, attention, onSelect }: {
  label: string
  hint: string
  icon: LucideIcon
  shape: 'pill' | 'round'
  active: boolean
  count?: number | undefined
  attention?: boolean | undefined
  onSelect: () => void
}) {
  const shown = count !== undefined && count > 0 ? count : undefined
  return (
    <button
      type="button"
      role="tab"
      aria-label={label}
      aria-selected={active}
      className={`wb-tab ${shape}${shown !== undefined ? ' has-count' : ''}${active ? ' active' : ''}`}
      title={attention ? `${hint}: something waits on you` : hint}
      onClick={onSelect}
    >
      {attention ? <PenMark kind="you" size={16} /> : <Icon size={shape === 'round' ? 16 : 14} aria-hidden />}
      {shape === 'pill' && <span className="wb-tab-label">{label}</span>}
      {shown !== undefined && <span className="wb-count">{shown}</span>}
    </button>
  )
}

const DOC_ICON: Record<DocTab['kind'], LucideIcon> = {
  artifact: FileText,
  preview: FileText,
  subagent: Bot,
  thread: MessagesSquare,
  exchange: MessagesSquare,
  settings: Settings2,
  sidechat: MessageCircleDashed,
}

function DocTabButton({ doc, active, onSelect, onClose }: { doc: DocTab; active: boolean; onSelect: () => void; onClose: () => void }) {
  const label = doc.kind === 'preview' ? fileName(doc.path) : doc.label
  const Icon = DOC_ICON[doc.kind]
  const title = doc.kind === 'preview' ? doc.path : doc.kind === 'subagent' ? `Subagent ${doc.label}` : doc.kind === 'thread' ? `Thread ${doc.label}` : doc.label
  return (
    <div className={`wb-tab doc${active ? ' active' : ''}`} role="tab" aria-selected={active} title={title}>
      <button type="button" className="wb-tab-main" onClick={onSelect}>
        <Icon size={14} aria-hidden />
        <span className="wb-tab-label">{label}</span>
      </button>
      <button type="button" className="wb-tab-close" aria-label={`Close ${label}`} onClick={onClose}>
        <X size={12} />
      </button>
    </div>
  )
}

function ResizeHandle({ onResize }: { onResize: (width: number) => void }) {
  const [dragging, setDragging] = useState(false)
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
        onResize(Math.round(Math.max(WORKBENCH_MIN_WIDTH, Math.min(max, window.innerWidth - event.clientX))))
      }}
      onPointerUp={event => {
        event.currentTarget.releasePointerCapture(event.pointerId)
        setDragging(false)
      }}
      // The window can lose the pointer mid-drag (focus change, a native dialog): never leave the line stuck on.
      onLostPointerCapture={() => setDragging(false)}
      onPointerCancel={() => setDragging(false)}
    />
  )
}
