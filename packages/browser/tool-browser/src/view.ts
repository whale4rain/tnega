import type { BrowserTree, BrowserTreeChild, BrowserTreeNode } from '@tnega/browser'

/**
 * How the browser tools put a page in front of the model: a compact text
 * form of the accessibility tree, cut to the viewport on large pages, and
 * after an action only the lines that changed. Search and section reads reach
 * the rest of the page without scrolling.
 */

/** Roles the model can act on; they always carry their ref. */
const INTERACTIVE: ReadonlySet<string> = new Set([
  'link', 'button', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'option', 'slider', 'spinbutton', 'treeitem', 'listbox',
])

/** Fields whose text is what the user typed: shown as `value=…` on the field's own line. */
const FIELDS: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'])

/** A page whose compact form is at most this long is shown whole. */
export const WHOLE_PAGE_CHARS = 12_000
/** Most characters of one view; beyond it the view says how to read on. */
export const VIEW_MAX_CHARS = 16_000
/** Most characters `browser_read` returns. */
export const READ_MAX_CHARS = 12_000
/** Characters of block text one search match shows. */
export const MATCH_CHARS = 700
/** Headings an outline lists. */
const OUTLINE_MAX = 50
/** Characters of one text line in a view; reads and matches give the whole text. */
const VIEW_LINE_CHARS = 300
/** A change bigger than this share of the view is shown as a new view instead. */
const CHANGE_SHARE = 0.5

export interface Line {
  text: string
  depth: number
  ref?: string
  /** Set on heading lines, for outlines and section reads. */
  level?: number
}

function quote(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, ' ').trim()
  return JSON.stringify(flat.length > max ? `${flat.slice(0, max)}…` : flat)
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/gu, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

/** Text worth a line of its own: skips separators such as "|" or "·". */
function meaningful(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

/** What a field holds when the page gives no value: its text, without the label or placeholder it repeats. */
function fieldText(node: BrowserTreeNode): string | undefined {
  if (!FIELDS.has(node.role) || !node.children.every(item => typeof item === 'string')) return undefined
  let typed = flat(node)
  for (const label of [node.name, node.placeholder]) {
    if (label && typed.startsWith(label)) typed = typed.slice(label.length).trim()
  }
  return typed
}

function flags(node: BrowserTreeNode): string {
  const out: string[] = []
  const typed = node.value ?? fieldText(node)
  if (node.level !== undefined && node.role === 'heading') out.push(`[level=${node.level}]`)
  if (node.checked === true) out.push('[checked]')
  else if (node.checked === 'mixed') out.push('[checked=mixed]')
  if (node.pressed === true) out.push('[pressed]')
  if (node.selected === true) out.push('[selected]')
  if (node.expanded === true) out.push('[expanded]')
  else if (node.expanded === false) out.push('[collapsed]')
  if (node.disabled === true) out.push('[disabled]')
  if (typed !== undefined && typed !== '' && typed !== node.name) out.push(`value=${quote(typed, 120)}`)
  if (node.placeholder !== undefined && node.placeholder !== '') out.push(`placeholder=${quote(node.placeholder, 80)}`)
  return out.length ? ` ${out.join(' ')}` : ''
}

/** Whether the node is drawn and lies wholly above or below the viewport. */
function offscreen(node: BrowserTreeNode, viewportHeight: number): boolean {
  const box = node.box
  if (!box || box.width <= 0 || box.height <= 0) return false
  return box.y + box.height <= 0 || box.y >= viewportHeight
}

interface RenderOptions {
  /** Leave out nodes outside the viewport of this height. */
  viewportHeight?: number
  /** Characters of a text line; absent for the full text. */
  lineChars?: number
  /** Add a link's address after it. */
  urls?: boolean
}

/** Whether `value` is just the name of the row before it, as a radio's label or a button's caption often is. */
function repeatsLast(out: readonly Line[], value: string): boolean {
  const last = out[out.length - 1]
  return last !== undefined && last.text.includes(` ${JSON.stringify(value.replace(/\s+/gu, ' ').trim())}`)
}

function render(children: readonly BrowserTreeChild[], options: RenderOptions, depth: number, out: Line[]): void {
  const lineChars = options.lineChars ?? Number.POSITIVE_INFINITY
  for (const child of children) {
    if (typeof child === 'string') {
      if (meaningful(child) && !repeatsLast(out, child)) out.push({ text: clip(child, lineChars), depth })
      continue
    }
    if (options.viewportHeight !== undefined && offscreen(child, options.viewportHeight)) continue
    const interactive = INTERACTIVE.has(child.role)
    const heading = child.role === 'heading'
    // A heading's accessible name can be missing when it holds code or links; its text names it then.
    const name = (child.name ?? '').trim() || (heading ? flat(child) : '')
    const shown = interactive || heading || (name !== '' && child.role !== 'generic' && child.role !== 'text')
    let inner = depth
    if (shown) {
      const ref = (interactive || heading) && child.ref ? child.ref : undefined
      const label = `${ref ? `[${ref}] ` : ''}${child.role}${name ? ` ${quote(name, 160)}` : ''}${flags(child)}`
      const url = options.urls && child.url ? ` <${child.url}>` : ''
      out.push({ text: `${label}${url}`, depth, ...(ref ? { ref } : {}), ...(heading ? { level: child.level ?? 2 } : {}) })
      inner = depth + 1
    }
    // A field's text is its value, already on its line; a native select's options stay listed.
    if (FIELDS.has(child.role) && !child.children.some(item => typeof item !== 'string')) continue
    if (child.text !== undefined && meaningful(child.text) && child.text.trim() !== name && (shown || !repeatsLast(out, child.text))) {
      out.push({ text: clip(child.text, lineChars), depth: inner })
    }
    // A named node whose only content is its own name says nothing more below.
    const texts = child.children.filter((item): item is string => typeof item === 'string')
    if (shown && name && texts.length === child.children.length && texts.join(' ').replace(/\s+/gu, ' ').trim() === name) continue
    if (!shown || !name) {
      render(child.children, options, inner, out)
      continue
    }
    // Text inside a named element that only repeats its name (a link's title and
    // subtitle, a button's label) says nothing new.
    const below: Line[] = []
    render(child.children, options, inner, below)
    const squashedName = squash(name)
    for (const row of below) {
      if (row.ref === undefined && row.level === undefined && squashedName.includes(squash(row.text))) continue
      out.push(row)
    }
  }
}

export function lines(nodes: readonly BrowserTreeChild[], options: RenderOptions = {}): Line[] {
  const out: Line[] = []
  render(nodes, options, 0, out)
  return out
}

export function text(rows: readonly Line[]): string {
  return rows.map(row => `${'  '.repeat(Math.min(row.depth, 12))}${row.text}`).join('\n')
}

function capped(body: string, max: number, note: string): string {
  return body.length > max ? `${body.slice(0, body.lastIndexOf('\n', max) > 0 ? body.lastIndexOf('\n', max) : max)}\n… (${note})` : body
}

/** Headings in page order, indented by level. */
export function outline(nodes: readonly BrowserTreeChild[]): string[] {
  return lines(nodes, { lineChars: 120 })
    .filter(row => row.level !== undefined)
    .map(row => `${'  '.repeat(Math.max(0, (row.level ?? 2) - 1))}${row.text.replace(/ \[level=\d+\]$/u, '')}`)
}

/** The parts of one view the next action is compared with. */
export interface ViewBasis {
  url: string
  rows: string[]
}

export interface PageView {
  text: string
  basis: ViewBasis
}

function where(tree: BrowserTree): string {
  const bottom = Math.min(tree.pageHeight || tree.scrollY + tree.viewport.height, tree.scrollY + tree.viewport.height)
  const more = tree.pageHeight > tree.scrollY + tree.viewport.height + 1
  return `Viewport: y ${tree.scrollY}–${bottom} of ${tree.pageHeight} px${more ? '; more below' : ''}. browser_find searches the whole page.`
}

/**
 * What the model sees of a page: the whole page when it is small, otherwise
 * the viewport (with an outline when the page is new); and against an earlier
 * view of the same page, only what changed.
 */
export function pageView(tree: BrowserTree, before: ViewBasis | undefined): PageView {
  const head = `URL: ${tree.url}\nTitle: ${tree.title}`
  const whole = lines(tree.nodes, { lineChars: VIEW_LINE_CHARS })
  const wholeText = text(whole)
  const small = wholeText.length <= WHOLE_PAGE_CHARS
  const rows = small ? whole : lines(tree.nodes, { viewportHeight: tree.viewport.height, lineChars: VIEW_LINE_CHARS })
  // Indented, so the same words in another place (a field and a list item) do not cancel out.
  const keys = rows.map(row => `${'  '.repeat(Math.min(row.depth, 12))}${row.text}`)
  const basis: ViewBasis = { url: tree.url, rows: keys }
  const place = small ? '' : `\n${where(tree)}`

  if (before && before.url === tree.url) {
    const change = changes(before.rows, keys)
    if (change.added.length === 0 && change.removed.length === 0) return { text: `${head}${place}\nNo change in ${small ? 'the page' : 'the viewport'}.`, basis }
    if (change.added.length + change.removed.length <= Math.max(keys.length, before.rows.length) * CHANGE_SHARE) {
      const diff = [...change.removed.map(row => `- ${row.trim()}`), ...change.added.map(row => `+ ${row.trim()}`)].join('\n')
      return {
        text: `${head}${place}\nChanged in ${small ? 'the page' : 'the viewport'} since the last view (- gone, + new):\n${capped(diff, VIEW_MAX_CHARS, 'more changes; browser_snapshot shows the current view')}`,
        basis,
      }
    }
  }

  const sections: string[] = []
  if (!small && before?.url !== tree.url) {
    const heads = outline(tree.nodes)
    if (heads.length > 1) {
      const shown = heads.slice(0, OUTLINE_MAX).join('\n')
      sections.push(`Outline (browser_read with a heading's ref reads its section):\n${shown}${heads.length > OUTLINE_MAX ? `\n… ${heads.length - OUTLINE_MAX} more headings` : ''}`)
    }
  }
  const body = small ? wholeText : text(rows)
  sections.push(`${small ? 'Page' : 'In the viewport'}:\n${capped(body || '(nothing readable)', VIEW_MAX_CHARS, 'view cut; browser_find or browser_read reach the rest')}`)
  return { text: `${head}${place}\n${sections.join('\n\n')}`, basis }
}

/** The whole page, compact, cut at `maxChars`. */
export function wholePage(tree: BrowserTree, maxChars: number): string {
  const body = text(lines(tree.nodes, { lineChars: VIEW_LINE_CHARS }))
  return `URL: ${tree.url}\nTitle: ${tree.title}\nWhole page:\n${capped(body || '(nothing readable)', maxChars, `cut at ${maxChars} of ${body.length} characters; browser_find or browser_read reach the rest`)}`
}

/** Lines only in `after` and lines only in `before`, counting repeats. */
export function changes(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  const remaining = new Map<string, number>()
  for (const row of before) remaining.set(row, (remaining.get(row) ?? 0) + 1)
  const added: string[] = []
  for (const row of after) {
    const left = remaining.get(row) ?? 0
    if (left > 0) remaining.set(row, left - 1)
    else added.push(row)
  }
  const removed: string[] = []
  const extra = new Map(remaining)
  for (const row of before) {
    const left = extra.get(row) ?? 0
    if (left > 0) { removed.push(row); extra.set(row, left - 1) }
  }
  return { added, removed }
}

/** All the text of a node, as it reads. */
function flat(child: BrowserTreeChild): string {
  if (typeof child === 'string') return child
  const own = child.children.length === 0 ? [child.name ?? '', child.text ?? ''] : [child.text ?? '']
  return [...own, ...child.children.map(flat)].filter(Boolean).join(' ').replace(/\s+/gu, ' ').trim()
}

/** Compare text without case or spacing: split text nodes join with spaces that the page does not show. */
function squash(value: string): string {
  return value.toLowerCase().replace(/\s+/gu, '')
}

/** Below this length a block is too small to show its context; a match goes one level up. */
const BLOCK_MIN_CHARS = 80

/** A match worth pointing at on its own: something to act on, a heading, or a block with some context. */
function standsAlone(node: BrowserTreeNode): boolean {
  return INTERACTIVE.has(node.role) || BLOCKS.has(node.role) || flat(node).length >= BLOCK_MIN_CHARS
}

/** Roles that read as a unit, however short: a paragraph, a list item, a table cell. */
const BLOCKS: ReadonlySet<string> = new Set([
  'heading', 'paragraph', 'listitem', 'term', 'definition', 'cell', 'columnheader', 'rowheader', 'row',
  'blockquote', 'caption', 'figure', 'article', 'alert', 'status', 'dialog', 'img',
])

/**
 * The smallest nodes that contain `query` and stand alone. A tiny match (a
 * word in a code span) is reported as the nearest enclosing block instead.
 * Returns whether anything under `children` was reported.
 */
function collect(children: readonly BrowserTreeChild[], query: string, out: BrowserTreeNode[]): boolean {
  let reported = false
  for (const child of children) {
    if (typeof child === 'string' || !squash(flat(child)).includes(query)) continue
    if (collect(child.children, query, out) || standsAlone(child)) {
      if (out.length === 0 || !reportedUnder(child, out)) out.push(child)
      reported = true
    }
  }
  return reported
}

/** Whether a match inside `node` was already reported, so `node` itself need not be. */
function reportedUnder(node: BrowserTreeNode, out: readonly BrowserTreeNode[]): boolean {
  const inside = (item: BrowserTreeChild): boolean => typeof item !== 'string' && (out.includes(item) || item.children.some(inside))
  return node.children.some(inside)
}

/** Show the part of `value` around the first place `query` matches, ignoring case and spacing. */
function around(value: string, query: string, width: number): string {
  if (value.length <= width) return value
  // Find the match in the text without spaces, then map back to where it starts in `value`.
  const positions: number[] = []
  let squashed = ''
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index)
    if (/\s/u.test(char)) continue
    squashed += char.toLowerCase()
    positions.push(index)
  }
  const at = squashed.indexOf(squash(query))
  const start = at >= 0 ? positions[at] ?? 0 : 0
  const from = Math.max(0, start - Math.floor(width * 0.4))
  return `${from > 0 ? '…' : ''}${value.slice(from, from + width)}${from + width < value.length ? '…' : ''}`
}

/** Blocks of the whole page that contain `query`, each with its ref and text. */
export function findText(tree: BrowserTree, query: string, limit: number): string {
  const wanted = squash(query)
  if (!wanted) return 'Give some text to search for.'
  const found: BrowserTreeNode[] = []
  // Top-level text outside any block still counts: report its own node.
  for (const child of tree.nodes) {
    if (typeof child === 'string' || !squash(flat(child)).includes(wanted)) continue
    if (!collect([child], wanted, found)) found.push(child)
  }
  if (!found.length) return `No match for ${JSON.stringify(query)} on ${tree.url}.`
  const rows = found.slice(0, limit).map(node => {
    const label = `${node.ref ? `[${node.ref}] ` : ''}${node.role}`
    const position = node.box && node.box.height > 0
      ? node.box.y + node.box.height <= 0 ? ' (above the viewport)' : node.box.y >= tree.viewport.height ? ' (below the viewport)' : ' (in the viewport)'
      : ''
    return `${label}${position}: ${around(flat(node), query, MATCH_CHARS)}`
  })
  const more = found.length > limit ? `\n… ${found.length - limit} more; search for something more exact` : ''
  return `${found.length} match${found.length === 1 ? '' : 'es'} for ${JSON.stringify(query)}. Act on a [ref] directly; browser_read gives a block or section in full.\n${rows.join('\n')}${more}`
}

function locate(children: readonly BrowserTreeChild[], ref: string): BrowserTreeNode | undefined {
  for (const child of children) {
    if (typeof child === 'string') continue
    if (child.ref === ref) return child
    const inner = locate(child.children, ref)
    if (inner) return inner
  }
  return undefined
}

/**
 * One block in full by ref, wherever it is on the page. A heading's ref reads
 * its section: from the heading to the next heading of the same or a higher
 * level.
 */
export function readRef(tree: BrowserTree, ref: string, maxChars = READ_MAX_CHARS): string | undefined {
  const node = locate(tree.nodes, ref)
  if (!node) return undefined
  let rows: Line[]
  if (node.role === 'heading') {
    const all = lines(tree.nodes, { urls: true })
    const start = all.findIndex(row => row.ref === ref)
    const level = node.level ?? 2
    let end = all.length
    for (let index = start + 1; index < all.length; index += 1) {
      const row = all[index]
      if (row?.level !== undefined && row.level <= level) { end = index; break }
    }
    rows = start >= 0 ? all.slice(start, end) : lines([node], { urls: true })
  } else {
    rows = lines([node], { urls: true })
  }
  const minDepth = rows.reduce((min, row) => Math.min(min, row.depth), Number.POSITIVE_INFINITY)
  const body = text(rows.map(row => ({ ...row, depth: row.depth - (Number.isFinite(minDepth) ? minDepth : 0) })))
  return capped(body || '(no readable text)', maxChars, `cut at ${maxChars} characters; read a smaller block`)
}
