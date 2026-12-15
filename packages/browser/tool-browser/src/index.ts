import type { Context } from '@tnega/core'
import {
  BrowserError,
  type BrowserAction,
  type BrowserConsoleEntry,
  type BrowserService,
} from '@tnega/browser'
import { withAttachments, type ToolDefinition, type ToolExecuteOptions } from '@tnega/tools'
import { findText, pageView, readRef, wholePage, type ViewBasis } from './view.js'

/** Tools that only observe the page. */
export const BROWSER_OBSERVE_TOOLS: readonly string[] = [
  'browser_snapshot',
  'browser_find',
  'browser_read',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
]

/** Tools that change the page or run code in it. */
export const BROWSER_ACT_TOOLS: readonly string[] = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_reload',
  'browser_click',
  'browser_hover',
  'browser_type',
  'browser_select_option',
  'browser_press_key',
  'browser_scroll',
  'browser_wait_for',
  'browser_resize',
  'browser_tabs',
  'browser_evaluate',
  'browser_steps',
]

export const DEFAULT_TOOL_BROWSER_NAMES: readonly string[] = [...BROWSER_OBSERVE_TOOLS, ...BROWSER_ACT_TOOLS]

/**
 * What an action's result shows of the page afterwards: `changes` (default)
 * shows what changed since the last view, or a fresh view on a new page;
 * `page` always shows a fresh view; `none` only the address and title.
 */
export type BrowserObserve = 'changes' | 'page' | 'none'

export interface ToolBrowserConfig {
  /** Leave these tools unregistered. */
  disabled?: readonly string[]
  observe?: BrowserObserve
  /** @deprecated Use `observe`; `false` is `observe: 'none'`. */
  snapshotAfterAction?: boolean
  /** Most characters of `browser_snapshot` with `full` (default 40,000). */
  fullPageMaxChars?: number
  timeoutMs?: number
}

/**
 * A browsing child for a subagent Provider: it works the pages in its own
 * context and hands back only what it found, so page text never fills the
 * parent's context. Composition passes it with a cheap model route.
 */
export const BROWSER_WORKER_PROFILE = {
  description: 'browses the agent browser on a cheaper model and returns only what it found; use it for lookups and flows that take many page steps',
  system: [
    'You are a browser worker. You have only the browser tools. Do the task in the agent browser, then answer with what the task asked for: the facts with the URL each came from, or what you did and how the page ended up.',
    'Work cheaply: every action already returns what changed, so do not snapshot after it. Find text with browser_find instead of scrolling, read one block with browser_read, and use browser_steps for a known sequence such as a form fill.',
    'Quote only what matters; never paste a whole page. If the task cannot be done, say what blocked it and where you stopped.',
  ].join('\n'),
  tools: ['browser_*'],
} as const

/** Most steps one `browser_steps` call may carry. */
export const BROWSER_MAX_STEPS = 32

/**
 * What a `browser_steps` step may do: actions on the page in view. No
 * navigation: approval is judged on the page's address before the call, so a
 * batch must not move to another site partway through.
 */
const STEP_KINDS = ['click', 'type', 'select', 'press', 'hover', 'scroll', 'wait'] as const

/** One row of a `browser_steps` call as a page action. */
export function browserStepOf(input: Args): BrowserAction {
  switch (input.action) {
    case 'click':
      return {
        op: 'click',
        ref: text(input, 'ref'),
        ...(input.button === 'right' || input.button === 'middle' ? { button: input.button } : {}),
        ...(input.doubleClick === true ? { doubleClick: true } : {}),
      }
    case 'type':
      if (typeof input.text !== 'string') throw new TypeError('text must be a string')
      return { op: 'type', ref: text(input, 'ref'), text: input.text, ...(input.submit === true ? { submit: true } : {}) }
    case 'select':
      if (!Array.isArray(input.values) || !input.values.every((value): value is string => typeof value === 'string')) throw new TypeError('values must be an array of strings')
      return { op: 'select', ref: text(input, 'ref'), values: input.values.filter((value): value is string => typeof value === 'string') }
    case 'press':
      return { op: 'press', key: text(input, 'key') }
    case 'hover':
      return { op: 'hover', ref: text(input, 'ref') }
    case 'scroll':
      return { op: 'scroll', deltaY: number(input, 'deltaY'), ...(input.deltaX !== undefined ? { deltaX: number(input, 'deltaX') } : {}) }
    case 'wait': {
      const appear = optionalText(input, 'text')
      const gone = optionalText(input, 'textGone')
      if (appear === undefined && gone === undefined && input.time === undefined) throw new TypeError('wait needs text, textGone or time')
      return {
        op: 'wait',
        ...(appear !== undefined ? { text: appear } : {}),
        ...(gone !== undefined ? { textGone: gone } : {}),
        ...(input.time !== undefined ? { ms: Math.min(10, Math.max(0, number(input, 'time'))) * 1000 } : {}),
      }
    }
    default:
      throw new TypeError(`action must be one of ${STEP_KINDS.join(', ')}`)
  }
}

/** The site of an address (`scheme://host:port`), or the address itself when it has none. */
function originOf(url: string): string {
  try {
    const origin = new URL(url).origin
    return origin === 'null' ? url : origin
  } catch {
    return url
  }
}

/** A step as the result names it: what it did and to which ref. */
function describeStep(action: BrowserAction): string {
  if ('ref' in action) return `${action.op} ${action.ref}`
  if (action.op === 'press') return `press ${action.key}`
  return action.op
}

/** Views kept to compare the next action with, one per tab. */
const VIEW_BASES = 16
const FULL_PAGE_MAX_CHARS = 40_000

type Args = Record<string, unknown>

function args(input: unknown): Args {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Args : {}
}

function text(input: Args, key: string): string {
  const value = input[key]
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${key} must be a non-empty string`)
  return value
}

function optionalText(input: Args, key: string): string | undefined {
  const value = input[key]
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new TypeError(`${key} must be a string`)
  return value
}

function number(input: Args, key: string, fallback?: number): number {
  const value = input[key] ?? fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${key} must be a number`)
  return value
}

const REF = { type: 'string', description: 'Element ref from the latest page view, search or read, e.g. "e12"' }
const ELEMENT = { type: 'string', description: 'Short human description of the element, for the activity log' }

function formatConsole(entries: readonly BrowserConsoleEntry[]): string {
  return entries.map(entry => `[${entry.type}] ${entry.text}${entry.location ? ` (${entry.location})` : ''}`).join('\n')
}

/**
 * The model-visible browser tools. They only reach the page through
 * `ctx.browser`, so the same tools drive the desktop app's embedded view and a
 * launched browser alike.
 */
export function browserTools(browser: BrowserService, config: ToolBrowserConfig = {}): ToolDefinition[] {
  const observe: BrowserObserve = config.observe ?? (config.snapshotAfterAction === false ? 'none' : 'changes')
  const fullMax = config.fullPageMaxChars ?? FULL_PAGE_MAX_CHARS
  const timeoutMs = config.timeoutMs ?? 60_000
  const signalOf = (options: ToolExecuteOptions) => options.signal ? { signal: options.signal } : {}

  // The last view of each tab, so the next action can show only what changed.
  // Not durable: after a restart the first action shows a fresh view.
  const bases = new Map<string, ViewBasis>()
  const tabKey = (): string => browser.tabs().find(tab => tab.active)?.id ?? 'page'
  const view = async (options: ToolExecuteOptions, fresh: boolean): Promise<string> => {
    const key = tabKey()
    const tree = await browser.tree(signalOf(options))
    const seen = pageView(tree, fresh ? undefined : bases.get(key))
    bases.delete(key)
    bases.set(key, seen.basis)
    if (bases.size > VIEW_BASES) {
      const oldest = bases.keys().next().value
      if (oldest !== undefined) bases.delete(oldest)
    }
    return seen.text
  }

  /** What the page did after one or more actions: console trouble, then the view. */
  const after = async (lines: string[], startedAt: number, state: { url: string; title: string }, options: ToolExecuteOptions): Promise<string> => {
    const problems = browser.console({ since: startedAt - 1, onlyProblems: true })
    if (problems.length) {
      lines.push(`Console errors/warnings since this action (${problems.length}):`, formatConsole(problems.slice(-5)))
    }
    if (observe === 'none') lines.unshift(`URL: ${state.url}`, `Title: ${state.title}`)
    else lines.push(await view(options, observe === 'page'))
    return lines.join('\n')
  }

  const act = async (action: BrowserAction, options: ToolExecuteOptions): Promise<string> => {
    const startedAt = Date.now()
    const result = await browser.act(action, signalOf(options))
    return after(result.note ? [result.note] : [], startedAt, result, options)
  }

  /**
   * Several actions in a row with one view at the end. Refs stay valid across
   * actions on the same page, so a form fill needs no look between fields.
   */
  const steps = async (actions: readonly BrowserAction[], options: ToolExecuteOptions): Promise<string> => {
    const startedAt = Date.now()
    const lines: string[] = []
    let state = { url: '', title: '' }
    // Approval was judged on this site before the call; a step that leaves it
    // (a link, a form post, a redirect) ends the batch there.
    const origin = originOf(browser.page().url)
    for (const [index, action] of actions.entries()) {
      try {
        const result = await browser.act(action, signalOf(options))
        state = result
        lines.push(`${index + 1}. ${describeStep(action)}: done${result.note ? ` (${result.note})` : ''}`)
        const now = originOf(result.url)
        if (now !== origin && index + 1 < actions.length) {
          lines.push(`The page moved from ${origin || 'a blank page'} to ${now}; steps ${index + 2} to ${actions.length} did not run. Look at the page and continue with single actions.`)
          break
        }
      } catch (error) {
        // A refusal is the call's answer, as it is for a single action.
        if (options.signal?.aborted || (error instanceof BrowserError && error.code === 'BROWSER_DENIED')) throw error
        const reason = error instanceof Error ? error.message : String(error)
        lines.push(`${index + 1}. ${describeStep(action)}: failed: ${reason}`)
        if (index + 1 < actions.length) lines.push(`Steps ${index + 2} to ${actions.length} did not run.`)
        break
      }
    }
    if (!state.url) {
      const tab = browser.tabs().find(item => item.active)
      if (tab) state = tab
    }
    return after(lines, startedAt, state, options)
  }

  const tool = (
    name: string,
    description: string,
    properties: Record<string, unknown>,
    required: string[],
    execute: (input: Args, options: ToolExecuteOptions) => unknown,
  ): ToolDefinition => ({
    schema: { name, description, parameters: { type: 'object', properties, ...(required.length ? { required } : {}) } },
    timeoutMs,
    metadata: { browser: BROWSER_OBSERVE_TOOLS.includes(name) ? 'observe' : 'act' },
    // Looking is safe to repeat after a restart; an action may already have happened.
    interruption: BROWSER_OBSERVE_TOOLS.includes(name) ? 'retry' : 'confirm',
    execute: (input, options) => execute(args(input), options),
  })

  return [
    tool('browser_navigate', 'Open a URL in the agent browser, e.g. the dev server (http://localhost:5173). Returns a view of the page.', {
      url: { type: 'string', description: 'URL; a bare host like localhost:3000 is accepted' },
    }, ['url'], (input, options) => act({ op: 'navigate', url: text(input, 'url') }, options)),
    tool('browser_navigate_back', 'Go back to the previous page.', {}, [], (_input, options) => act({ op: 'back' }, options)),
    tool('browser_reload', 'Reload the current page, e.g. after changing code without hot reload.', {}, [], (_input, options) => act({ op: 'reload' }, options)),
    tool('browser_snapshot', 'Look at the current page as compact text: the whole page when it is small, else an outline and what is in the viewport. Elements carry refs like [e12] that the other browser tools take. Every action already returns what changed, so call this only to see the page afresh. full reads the whole page (costly on large pages; browser_find is cheaper).', {
      full: { type: 'boolean', description: 'The whole page, not only the viewport' },
    }, [], async (input, options) => {
      if (input.full !== true) return await view(options, true)
      return wholePage(await browser.tree(signalOf(options)), fullMax)
    }),
    tool('browser_find', 'Search the whole page, not only the viewport, for text. Returns each matching block with its ref and text, and whether it is in the viewport. Use it instead of scrolling to find content or an element.', {
      text: { type: 'string', description: 'Words to find; case and spacing are ignored' },
      limit: { type: 'number', description: 'Most matches to return (default 10)' },
    }, ['text'], async (input, options) => {
      const limit = typeof input.limit === 'number' && input.limit >= 1 ? Math.min(Math.floor(input.limit), 50) : 10
      return findText(await browser.tree(signalOf(options)), text(input, 'text'), limit)
    }),
    tool('browser_read', 'Read one block of the page in full by ref, wherever it is on the page, links with their addresses. A heading\'s ref reads its whole section.', {
      ref: REF,
    }, ['ref'], async (input, options) => {
      const ref = text(input, 'ref')
      const tree = await browser.tree(signalOf(options))
      const body = readRef(tree, ref)
      if (body === undefined) throw new BrowserError('BROWSER_STALE_REF', `ref ${ref} is not on the page any more; look at the page again`)
      return `${tree.url}, ${ref}:\n${body}`
    }),
    tool('browser_click', 'Click an element by ref. Menus that open after the click show in the returned changes; for a native <select> use browser_select_option.', {
      ref: REF,
      element: ELEMENT,
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      doubleClick: { type: 'boolean' },
    }, ['ref'], (input, options) => act({
      op: 'click',
      ref: text(input, 'ref'),
      ...(optionalText(input, 'element') ? { element: optionalText(input, 'element')! } : {}),
      ...(input.button === 'right' || input.button === 'middle' ? { button: input.button } : {}),
      ...(input.doubleClick === true ? { doubleClick: true } : {}),
    }, options)),
    tool('browser_hover', 'Hover over an element by ref, e.g. to check hover styles or open a menu.', { ref: REF, element: ELEMENT }, ['ref'], (input, options) => act({ op: 'hover', ref: text(input, 'ref') }, options)),
    tool('browser_type', 'Replace the text of an input, textarea or contenteditable element; optionally press Enter.', {
      ref: REF,
      element: ELEMENT,
      text: { type: 'string' },
      submit: { type: 'boolean', description: 'Press Enter after typing' },
    }, ['ref', 'text'], (input, options) => {
      if (typeof input.text !== 'string') throw new TypeError('text must be a string')
      return act({ op: 'type', ref: text(input, 'ref'), text: input.text, ...(input.submit === true ? { submit: true } : {}) }, options)
    }),
    tool('browser_select_option', 'Choose option(s) in a <select> by value or label.', {
      ref: REF,
      element: ELEMENT,
      values: { type: 'array', items: { type: 'string' } },
    }, ['ref', 'values'], (input, options) => {
      if (!Array.isArray(input.values) || !input.values.every(value => typeof value === 'string')) throw new TypeError('values must be an array of strings')
      return act({ op: 'select', ref: text(input, 'ref'), values: input.values as string[] }, options)
    }),
    tool('browser_press_key', 'Press a key or chord on the focused element, e.g. "Enter", "Escape", "Control+A", "ArrowDown".', {
      key: { type: 'string' },
    }, ['key'], (input, options) => act({ op: 'press', key: text(input, 'key') }, options)),
    tool('browser_scroll', 'Scroll the page with the mouse wheel. Positive deltaY scrolls down.', {
      deltaY: { type: 'number' },
      deltaX: { type: 'number' },
    }, ['deltaY'], (input, options) => act({
      op: 'scroll',
      deltaY: number(input, 'deltaY'),
      ...(input.deltaX !== undefined ? { deltaX: number(input, 'deltaX') } : {}),
    }, options)),
    tool('browser_wait_for', 'Wait until text appears, until text disappears, or for a number of seconds (max 10).', {
      text: { type: 'string' },
      textGone: { type: 'string' },
      time: { type: 'number', description: 'Seconds' },
    }, [], (input, options) => {
      const appear = optionalText(input, 'text')
      const gone = optionalText(input, 'textGone')
      return act({
        op: 'wait',
        ...(appear !== undefined ? { text: appear } : {}),
        ...(gone !== undefined ? { textGone: gone } : {}),
        ...(input.time !== undefined ? { ms: number(input, 'time') * 1000 } : {}),
      }, options)
    }),
    tool('browser_steps', `Run several page actions in order in one call, stopping at the first that fails, then return one view of the page. Use it when you already know the next actions on this page, e.g. fill a form and submit it: refs from the latest view stay valid between steps. Open another page with browser_navigate first; after a step that loads another page, later steps should not use old refs. At most ${BROWSER_MAX_STEPS} steps.`, {
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: BROWSER_MAX_STEPS,
        description: 'The actions, each with the fields of its single tool (browser_click, browser_type, ...)',
        items: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: [...STEP_KINDS] },
            ref: REF,
            text: { type: 'string', description: 'type: the text; wait: text to wait for' },
            submit: { type: 'boolean', description: 'type: press Enter after' },
            values: { type: 'array', items: { type: 'string' }, description: 'select: values or labels' },
            key: { type: 'string', description: 'press: a key or chord' },
            deltaY: { type: 'number', description: 'scroll: positive scrolls down' },
            deltaX: { type: 'number', description: 'scroll: positive scrolls right' },
            textGone: { type: 'string', description: 'wait: text to wait to disappear' },
            time: { type: 'number', description: 'wait: seconds, at most 10' },
            button: { type: 'string', enum: ['left', 'right', 'middle'] },
            doubleClick: { type: 'boolean' },
          },
          required: ['action'],
        },
      },
    }, ['steps'], (input, options) => {
      const rows = input.steps
      if (!Array.isArray(rows) || !rows.length) throw new TypeError('steps must list at least one step')
      if (rows.length > BROWSER_MAX_STEPS) throw new TypeError(`at most ${BROWSER_MAX_STEPS} steps in one call`)
      const actions = rows.map((row, index) => {
        try {
          return browserStepOf(args(row))
        } catch (error) {
          throw new TypeError(`step ${index + 1}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
        }
      })
      return steps(actions, options)
    }),
    tool('browser_resize', 'Resize the page viewport, e.g. 375x812 to check a mobile layout.', {
      width: { type: 'number' },
      height: { type: 'number' },
    }, ['width', 'height'], (input, options) => act({ op: 'resize', width: number(input, 'width'), height: number(input, 'height') }, options)),
    tool('browser_tabs', 'List, open, switch or close browser tabs. Every other browser tool works on the active tab.', {
      action: { type: 'string', enum: ['list', 'new', 'select', 'close'] },
      id: { type: 'string', description: 'Tab id from the list, for select and close (close defaults to the active tab)' },
      url: { type: 'string', description: 'Address to open in the new tab' },
    }, ['action'], async (input, options) => {
      const action = input.action
      const id = optionalText(input, 'id')
      if (action === 'new') {
        const url = optionalText(input, 'url')
        return act({ op: 'tab_new', ...(url ? { url } : {}) }, options)
      }
      if (action === 'select') return act({ op: 'tab_select', id: text(input, 'id') }, options)
      if (action === 'close') return act({ op: 'tab_close', ...(id ? { id } : {}) }, options)
      if (action !== 'list') throw new TypeError('action must be list, new, select or close')
      const tabs = browser.tabs()
      return tabs.length
        ? tabs.map(tab => `${tab.active ? '*' : ' '} ${tab.id}  ${tab.title || '(untitled)'}  ${tab.url}`).join('\n')
        : 'No tabs open yet; browser_navigate opens one.'
    }),
    tool('browser_take_screenshot', 'Capture what the page looks like, to check layout, styling and visual bugs. The image is attached for you to look at; use browser_find or browser_snapshot to find elements.', {
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page' },
      ref: { ...REF, description: 'Capture only this element' },
    }, [], async (input, options) => {
      const ref = optionalText(input, 'ref')
      const shot = await browser.screenshot({
        ...(options.signal ? { signal: options.signal } : {}),
        ...(input.fullPage === true ? { fullPage: true } : {}),
        ...(ref ? { ref } : {}),
      })
      return withAttachments(
        `Screenshot of ${shot.url}${ref ? ` (element ${ref})` : ''}`,
        [{ type: 'image', mediaType: shot.mediaType, data: shot.data, name: 'screenshot.jpg' }],
      )
    }),
    tool('browser_console_messages', 'Read the page console: logs, warnings, errors and uncaught exceptions.', {
      onlyErrors: { type: 'boolean', description: 'Only errors and warnings' },
      limit: { type: 'number' },
    }, [], input => {
      const entries = browser.console({
        ...(input.onlyErrors === true ? { onlyProblems: true } : {}),
        limit: typeof input.limit === 'number' ? input.limit : 100,
      })
      return entries.length ? formatConsole(entries) : 'No console messages.'
    }),
    tool('browser_network_requests', 'List network requests the page made, with status codes. Useful to spot failing API calls or missing assets.', {
      onlyFailed: { type: 'boolean', description: 'Only failed requests and 4xx/5xx responses' },
      limit: { type: 'number' },
    }, [], input => {
      const entries = browser.network({
        ...(input.onlyFailed === true ? { onlyProblems: true } : {}),
        limit: typeof input.limit === 'number' ? input.limit : 100,
      })
      if (!entries.length) return 'No network requests recorded.'
      return entries.map(entry => `${entry.method} ${entry.url} → ${entry.failure ?? entry.status ?? 'pending'} (${entry.resourceType})`).join('\n')
    }),
    tool('browser_evaluate', 'Run JavaScript in the page and return its JSON value, e.g. "document.title" or "() => getComputedStyle(document.body).fontSize".', {
      function: { type: 'string', description: 'An expression or a () => {...} function' },
    }, ['function'], async (input, options) => {
      const value = await browser.evaluate(text(input, 'function'), options.signal ? { signal: options.signal } : {})
      return value === undefined ? 'undefined' : value
    }),
  ]
}

export const name = 'tool-browser'

export function apply(ctx: Context, config: ToolBrowserConfig = {}): void {
  const registry = ctx.tools
  const disabled = new Set(config.disabled ?? [])
  for (const definition of browserTools(ctx.browser, config)) {
    if (!disabled.has(definition.schema.name)) registry.register(definition)
  }
}

/** Mount: `await ctx.plugin(toolBrowser)`; needs `ctx.tools` and `ctx.browser`. */
export const toolBrowser = {
  name,
  inject: ['tools', 'browser'],
  apply,
}

export { BrowserError }
