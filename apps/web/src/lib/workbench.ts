/**
 * The Workbench: one right-hand panel for everything you and the agent work
 * on — the workspace's files, its changes, a terminal, the browser, the
 * session's context — plus
 * documents and transcripts opened from the conversation. The conversation
 * is where you talk about the work; the Workbench is where the work is.
 *
 * Every tab is opened on demand and closes again, as in Claude's app: the `+`
 * after the tabs (or the launcher shown while no tab is open) opens a tool,
 * the conversation opens documents. This module is the panel's state, kept
 * pure so App only wires it up.
 *
 * In a Project the same panel leads with the project's own tabs — Sky, Board,
 * Library, Routines — and opens threads and project settings as closable
 * tabs, so the project screen behaves like a session's.
 */

import type { ArtifactFact } from './project-types'

export type ToolId = 'overview' | 'files' | 'changes' | 'pull' | 'terminal' | 'browser' | 'memory' | 'context'

export const TOOLS: readonly ToolId[] = ['overview', 'files', 'changes', 'pull', 'terminal', 'browser', 'memory', 'context']

export type ProjectTabId = 'sky' | 'board' | 'library' | 'routines'

export const PROJECT_TABS: readonly ProjectTabId[] = ['sky', 'board', 'library', 'routines']

export function projectTabKey(tab: ProjectTabId): string {
  return `project:${tab}`
}

export const BOARD_KEY = projectTabKey('board')

/** The project's sky (docs/design/app.md, "Sky"): the first tab, where a project opens. */
export const SKY_KEY = projectTabKey('sky')

export type DocTab =
  | { key: string; kind: 'artifact'; artifact: ArtifactFact; label: string }
  | { key: string; kind: 'preview'; path: string }
  /** An artifact this task made (docs/design/app.md, "Artifacts"); its tab sits after Changes. */
  | { key: string; kind: 'library'; id: string; label: string }
  | { key: string; kind: 'subagent'; id: string; label: string }
  | { key: string; kind: 'thread'; id: string; label: string }
  | { key: string; kind: 'exchange'; firstId: string; secondId: string; label: string }
  | { key: string; kind: 'settings'; label: string }
  | { key: string; kind: 'sidechat'; label: string; ask?: SideAsk }

/**
 * A question for the temporary chat (`/btw`): asked as soon as the tab shows
 * it. `session` is the session it is about; `nonce` changes on every ask, so
 * asking the same thing twice asks twice.
 */
export interface SideAsk {
  question: string
  session?: { id: string; title: string }
  nonce: number
}

export const SIDE_CHAT_KEY = 'side-chat'

/** A file to bring into view when a tool opens (a changed file, a file to edit). */
export interface Focus {
  tool: 'files' | 'changes'
  path: string
  /** Changes on every request, so focusing the same path twice still scrolls to it. */
  nonce: number
}

/** The `active` value while no tab is shown: the panel lists what it can open. */
export const LAUNCHER = ''

export interface WorkbenchState {
  open: boolean
  /** A tool id, the `key` of an open document, or `LAUNCHER`. */
  active: string
  /** The tools open as tabs, in the order they were opened. Context is never one: Overview's meter opens it. */
  tools: ToolId[]
  docs: DocTab[]
  focus?: Focus
}

export const INITIAL_WORKBENCH: WorkbenchState = { open: false, active: LAUNCHER, tools: [], docs: [] }

/** Add a tool's tab, at the end, unless it is open already. */
function withTool(state: WorkbenchState, tool: ToolId): ToolId[] {
  return tool === 'context' || state.tools.includes(tool) ? state.tools : [...state.tools, tool]
}

/** Where the panel goes when the shown tab closes: the last open tool, else the last document, else the launcher. */
function lastTab(tools: readonly ToolId[], docs: readonly DocTab[]): string {
  return tools.at(-1) ?? docs.at(-1)?.key ?? LAUNCHER
}

export function isTool(value: string): value is ToolId {
  return (TOOLS as readonly string[]).includes(value)
}

export function isProjectTab(value: string): boolean {
  return PROJECT_TABS.some(tab => projectTabKey(tab) === value)
}

/** Tabs that only exist inside a project: its fixed tabs, its threads and its settings. */
export function isProjectKey(value: string): boolean {
  return isProjectTab(value) || value.startsWith('artifact:') || value.startsWith('thread:') || value.startsWith('exchange:') || value === 'project-settings'
}

export function openTool(state: WorkbenchState, tool: ToolId, path?: string): WorkbenchState {
  const next: WorkbenchState = { ...state, open: true, active: tool, tools: withTool(state, tool) }
  if (path && (tool === 'files' || tool === 'changes')) next.focus = { tool, path, nonce: (state.focus?.nonce ?? 0) + 1 }
  return next
}

/** The header button: show the panel where it was, or hide it. */
export function toggle(state: WorkbenchState): WorkbenchState {
  return { ...state, open: !state.open }
}

export type NewDoc =
  | { kind: 'artifact'; artifact: ArtifactFact; label: string }
  | { kind: 'preview'; path: string }
  | { kind: 'library'; id: string; label: string }
  | { kind: 'subagent'; id: string; label: string }
  | { kind: 'thread'; id: string; label: string }
  | { kind: 'exchange'; firstId: string; secondId: string; label: string }
  | { kind: 'settings'; label: string }
  | { kind: 'sidechat'; label: string; ask?: SideAsk }

function withKey(doc: NewDoc): DocTab {
  switch (doc.kind) {
    case 'artifact': return { ...doc, key: `artifact:${doc.artifact.data.hash}` }
    case 'preview': return { ...doc, key: `preview:${doc.path}` }
    case 'library': return { ...doc, key: `library:${doc.id}` }
    case 'subagent': return { ...doc, key: `subagent:${doc.id}` }
    case 'thread': return { ...doc, key: `thread:${doc.id}` }
    case 'exchange': return { ...doc, key: `exchange:${[doc.firstId, doc.secondId].sort().join(':')}` }
    case 'settings': return { ...doc, key: 'project-settings' }
    case 'sidechat': return { ...doc, key: SIDE_CHAT_KEY }
  }
}

/** Open (or return to) a document tab. The same file or transcript never opens twice. */
export function openDoc(state: WorkbenchState, doc: NewDoc): WorkbenchState {
  const tab = withKey(doc)
  const existing = state.docs.find(item => item.key === tab.key)
  // A thread can be renamed while its tab is open; keep the label current.
  const docs = existing
    ? state.docs.map(item => (item.key === tab.key ? tab : item))
    : [...state.docs, tab]
  return { ...state, open: true, active: tab.key, docs }
}

/**
 * Open the temporary chat. With `ask`, it asks that question (`/btw`); without,
 * it shows the chat as it is, or a fresh one.
 */
export function openSideChat(state: WorkbenchState, ask?: Omit<SideAsk, 'nonce'>): WorkbenchState {
  const existing = state.docs.find(doc => doc.kind === 'sidechat')
  const previous = existing?.kind === 'sidechat' ? existing.ask?.nonce ?? 0 : 0
  return openDoc(state, { kind: 'sidechat', label: 'Temporary chat', ...(ask ? { ask: { ...ask, nonce: previous + 1 } } : existing?.kind === 'sidechat' && existing.ask ? { ask: existing.ask } : {}) })
}

/** Show a project tab (Sky, Board, Library, Routines). */
export function openProjectTab(state: WorkbenchState, tab: ProjectTabId): WorkbenchState {
  return { ...state, open: true, active: projectTabKey(tab) }
}

/**
 * Entering a project: drop another project's threads and show its Sky.
 * Leaving it (`projectId` undefined): drop project tabs and fall back to a tool.
 * On a phone (`sheet`) the Workbench is a sheet over the whole screen, so the
 * Sky is chosen but stays folded: the room shows first, the Sky one tap away.
 */
export function enterProject(state: WorkbenchState, projectId: string | undefined, previous: string | undefined, sheet = false): WorkbenchState {
  const docs = state.docs.filter(doc => doc.kind === 'preview' || doc.kind === 'library' || doc.kind === 'subagent' || doc.kind === 'sidechat')
  if (!projectId) {
    return { ...state, docs, active: isProjectKey(state.active) ? lastTab(state.tools, docs) : state.active }
  }
  if (projectId === previous) return state
  return { ...state, docs, open: sheet ? false : true, active: SKY_KEY }
}

/** Closing the active document falls back to its left neighbour, then to the given tab (by default the last open tool, or the launcher). */
export function closeDoc(state: WorkbenchState, key: string, fallback?: string): WorkbenchState {
  const index = state.docs.findIndex(doc => doc.key === key)
  if (index < 0) return state
  const docs = state.docs.filter(doc => doc.key !== key)
  if (state.active !== key) return { ...state, docs }
  const neighbour = docs[Math.max(0, index - 1)]
  return { ...state, docs, active: neighbour?.key ?? fallback ?? lastTab(state.tools, []) }
}

/**
 * Close a tool's tab. While it was shown (Overview also while its Context report is), the panel moves to
 * its left neighbour, then to the given tab, then to the last document, then to the launcher.
 */
export function closeTool(state: WorkbenchState, tool: ToolId, fallback?: string): WorkbenchState {
  const index = state.tools.indexOf(tool)
  if (index < 0) return state
  const tools = state.tools.filter(item => item !== tool)
  const shown = state.active === tool || (tool === 'overview' && state.active === 'context')
  if (!shown) return { ...state, tools }
  const neighbour = tools[Math.max(0, index - 1)]
  return { ...state, tools, active: neighbour ?? fallback ?? lastTab([], state.docs) }
}

export function select(state: WorkbenchState, key: string): WorkbenchState {
  if (isTool(key)) return { ...state, open: true, active: key, tools: withTool(state, key) }
  return isProjectTab(key) || state.docs.some(doc => doc.key === key) ? { ...state, open: true, active: key } : state
}

/** Whether the panel is open, its tool tabs and which one it shows outlive a reload; documents do not. */
export function restore(saved: unknown): WorkbenchState {
  if (!saved || typeof saved !== 'object') return INITIAL_WORKBENCH
  const open = Reflect.get(saved, 'open') === true
  const listed: unknown = Reflect.get(saved, 'tools')
  const tools: ToolId[] = []
  if (Array.isArray(listed)) {
    for (const item of listed) if (typeof item === 'string' && isTool(item) && item !== 'context' && !tools.includes(item)) tools.push(item)
  }
  const active = Reflect.get(saved, 'active')
  return { open, active: typeof active === 'string' && isTool(active) && tools.includes(active) ? active : lastTab(tools, []), tools, docs: [] }
}

export function persisted(state: WorkbenchState): { open: boolean; active: string; tools: ToolId[] } {
  const active = state.active === 'context' ? 'overview' : state.active
  return { open: state.open, active: isTool(active) && state.tools.includes(active) ? active : lastTab(state.tools, []), tools: state.tools }
}
