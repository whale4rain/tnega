import type { BrowserPageState } from './types.js'

/** An element's box in CSS pixels, relative to the viewport. */
export interface BrowserBox {
  x: number
  y: number
  width: number
  height: number
}

/**
 * One node of the page's accessibility tree. Refs are the same ids the
 * actions take (`e12`), and a Provider keeps them stable while the element
 * stays on the page, so two reads of one page line up.
 */
export interface BrowserTreeNode {
  role: string
  name?: string
  ref?: string
  /** The node's text when it is the only child. */
  text?: string
  /** Absent when the Provider cannot measure; `0×0` for nodes that draw no box of their own. */
  box?: BrowserBox
  level?: number
  checked?: boolean | 'mixed'
  pressed?: boolean | 'mixed'
  selected?: boolean
  expanded?: boolean
  disabled?: boolean
  value?: string
  placeholder?: string
  url?: string
  children: BrowserTreeChild[]
}

/** A node, or a plain run of text between nodes. */
export type BrowserTreeChild = BrowserTreeNode | string

/**
 * The whole page as structured data, plus where the viewport is on it. The
 * tree covers the whole page whatever the scroll position; `scrollY` and
 * `viewport` say which part is on screen.
 */
export interface BrowserTree extends BrowserPageState {
  nodes: BrowserTreeChild[]
  viewport: { width: number; height: number }
  scrollY: number
  pageHeight: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function box(value: unknown): BrowserBox | undefined {
  if (!isRecord(value)) return undefined
  const { x, y, width, height } = value
  return finite(x) && finite(y) && finite(width) && finite(height) ? { x, y, width, height } : undefined
}

function tristate(value: unknown): boolean | 'mixed' | undefined {
  return typeof value === 'boolean' || value === 'mixed' ? value : undefined
}

const MAX_DEPTH = 256

function child(value: unknown, depth: number): BrowserTreeChild | undefined {
  if (typeof value === 'string') return value
  if (!isRecord(value) || typeof value.role !== 'string' || depth > MAX_DEPTH) return undefined
  const text = (key: string): string | undefined => {
    const field = value[key]
    if (typeof field === 'string') return field
    return finite(field) ? String(field) : undefined
  }
  const node: BrowserTreeNode = { role: value.role, children: [] }
  const name = text('name')
  if (name !== undefined) node.name = name
  const ref = text('ref')
  if (ref !== undefined) node.ref = ref
  const own = text('text')
  if (own !== undefined) node.text = own
  const measured = box(value.box)
  if (measured) node.box = measured
  if (finite(value.level)) node.level = value.level
  const checked = tristate(value.checked)
  if (checked !== undefined) node.checked = checked
  const pressed = tristate(value.pressed)
  if (pressed !== undefined) node.pressed = pressed
  if (typeof value.selected === 'boolean') node.selected = value.selected
  if (typeof value.expanded === 'boolean') node.expanded = value.expanded
  if (typeof value.disabled === 'boolean') node.disabled = value.disabled
  const current = text('value')
  if (current !== undefined) node.value = current
  const placeholder = text('placeholder')
  if (placeholder !== undefined) node.placeholder = placeholder
  const url = text('url')
  if (url !== undefined) node.url = url
  if (Array.isArray(value.children)) node.children = children(value.children, depth + 1)
  return node
}

function children(values: readonly unknown[], depth: number): BrowserTreeChild[] {
  const out: BrowserTreeChild[] = []
  for (const value of values) {
    const parsed = child(value, depth)
    if (parsed !== undefined) out.push(parsed)
  }
  return out
}

/**
 * Read tree nodes from plain data, such as Playwright's `ariaSnapshotJSON` or
 * a tree that crossed a wire. Unknown fields are dropped; entries that are not
 * nodes or text are skipped.
 */
export function parseBrowserTreeNodes(value: unknown): BrowserTreeChild[] {
  if (Array.isArray(value)) return children(value, 0)
  const single = child(value, 0)
  return single === undefined ? [] : [single]
}

/** Read a whole {@link BrowserTree} from plain data, or `undefined` when its shape is wrong. */
export function parseBrowserTree(value: unknown): BrowserTree | undefined {
  if (!isRecord(value) || typeof value.url !== 'string' || typeof value.title !== 'string') return undefined
  const viewport = value.viewport
  if (!isRecord(viewport) || !finite(viewport.width) || !finite(viewport.height)) return undefined
  if (!finite(value.scrollY) || !finite(value.pageHeight) || !Array.isArray(value.nodes)) return undefined
  return {
    url: value.url,
    title: value.title,
    nodes: children(value.nodes, 0),
    viewport: { width: viewport.width, height: viewport.height },
    scrollY: value.scrollY,
    pageHeight: value.pageHeight,
  }
}
