import { describe, expect, it } from 'vitest'

import type { AgentRequestEvent } from '@tnega/agent'
import { Context } from '@tnega/core'
import {
  ComputerError,
  ComputerService,
  type ComputerAction,
  type ComputerActionResult,
  type ComputerApp,
  type ComputerScreenshot,
  type ComputerTree,
  type ComputerTreeOptions,
  type ComputerWindow,
} from '@tnega/computer'
import { decodePng, encodePng, type Bitmap } from '@tnega/computer-image'
import { tools, type ToolResult } from '@tnega/tools'

import { COMPUTER_ACT_TOOLS, parseKeys, toolComputer, type ToolComputerConfig } from '../src/index.js'

const WINDOWS: ComputerWindow[] = [
  { id: 1, pid: 10, app: 'chrome.exe', title: 'Example', bounds: { x: 0, y: 0, width: 1280, height: 800 }, onScreen: true },
  { id: 2, pid: 20, app: 'notepad.exe', title: 'notes', bounds: { x: 0, y: 0, width: 600, height: 400 }, onScreen: true },
]

class FakeComputer extends ComputerService {
  performed: ComputerAction[] = []
  open = [...WINDOWS]
  shotFails = false
  /** What the last action reports beyond its note, e.g. an unconfirmed change. */
  outcome: Partial<ComputerActionResult> = {}

  async windows(): Promise<ComputerWindow[]> {
    return this.open
  }

  /** Real pixels to capture; absent, the screenshot is a stand-in no decoder reads. */
  pixels: Bitmap | undefined
  /** The framed tree rows a marks read gets. */
  framed = ''

  async screenshot(windowId: number): Promise<ComputerScreenshot> {
    const window = this.open.find(item => item.id === windowId)
    if (this.shotFails) throw new ComputerError('COMPUTER_FAILED', 'capture timed out')
    if (!window) throw new ComputerError('COMPUTER_NO_WINDOW', `window ${windowId} is not open`)
    if (this.pixels) {
      const { width, height } = this.pixels
      return { windowId, app: window.app, title: window.title, width, height, mediaType: 'image/png', data: Buffer.from(encodePng(this.pixels)).toString('base64') }
    }
    return { windowId, app: window.app, title: window.title, width: 1280, height: 800, mediaType: 'image/png', data: 'cG5n' }
  }

  async zoom(windowId: number): Promise<ComputerScreenshot> {
    return this.screenshot(windowId)
  }

  override async apps(): Promise<ComputerApp[]> {
    return [
      { name: 'Notepad', id: 'Microsoft.WindowsNotepad', running: true, pid: 20, windowIds: [2] },
      { name: 'Google Chrome', id: 'Chrome', running: true, pid: 10, windowIds: [1] },
      { name: 'Calculator', id: 'Microsoft.WindowsCalculator', running: false, windowIds: [] },
    ]
  }

  treeOptions: Array<ComputerTreeOptions | undefined> = []

  override async tree(windowId: number, options?: ComputerTreeOptions): Promise<ComputerTree> {
    this.treeOptions.push(options)
    if (options?.frames && this.framed) return { windowId, app: 'chrome.exe', title: 'Example', snapshotId: 's00000003', markdown: this.framed, total: 2, returned: 2, truncated: false }
    return { windowId, app: 'chrome.exe', title: 'Example', snapshotId: 's00000002', markdown: '- [5] button "Save"\n', total: 40, returned: 3, truncated: true }
  }

  protected async runAction(action: ComputerAction): Promise<ComputerActionResult> {
    this.performed.push(action)
    if (action.op === 'launch') return { note: `Launched ${action.app}${action.id ? ` (${action.id})` : ''}` }
    if (action.op === 'clipboard-read') return { note: 'The clipboard holds 6 characters of text.', text: 'copied' }
    if (action.op === 'clipboard-write') return { note: `Put ${action.text.length} characters on the clipboard` }
    if (action.op === 'steps') return { note: `Ran ${action.steps.length} steps`, windowId: action.windowId, steps: action.steps.map(step => ({ ok: true, note: step.op })) }
    // Ctrl+W closes the window.
    if (action.op === 'key' && action.keys.join('+') === 'ctrl+w') this.open = this.open.filter(window => window.id !== action.windowId)
    return { note: `${action.op} done`, windowId: action.windowId, ...this.outcome }
  }
}

async function setup(config: ToolComputerConfig = {}) {
  const ctx = new Context()
  await ctx.plugin(tools)
  const computer = new FakeComputer(ctx)
  await ctx.plugin(toolComputer, { settleMs: 0, ...config })
  const run = (name: string, input: unknown): Promise<ToolResult> => ctx.get('tools').execute(name, input)
  return { ctx, computer, run }
}

function canvas(width: number, height: number): Bitmap {
  const data = new Uint8Array(width * height * 4).fill(250)
  return { width, height, data }
}

function paint(bitmap: Bitmap, x1: number, y1: number, x2: number, y2: number): Bitmap {
  const data = new Uint8Array(bitmap.data)
  for (let y = y1; y < y2; y += 1) data.fill(0, (y * bitmap.width + x1) * 4, (y * bitmap.width + x2) * 4)
  return { ...bitmap, data }
}

function imageOf(result: ToolResult): Bitmap | undefined {
  const image = result.attachments?.[0]
  return image ? decodePng(Buffer.from(image.data ?? '', 'base64')) : undefined
}

describe('tool-computer screenshots', () => {
  it('sends only the part that changed after an action, and nothing when the window looks the same', async () => {
    const { computer, run } = await setup()
    computer.pixels = canvas(400, 300)
    const first = await run('computer_screenshot', { window_id: 1 })
    expect(imageOf(first)?.width).toBe(400)

    computer.pixels = paint(computer.pixels, 100, 100, 140, 120)
    const second = await run('computer_click', { window_id: 1, x: 120, y: 110 })
    expect(String(second.output)).toMatch(/only the part that changed since the last screenshot: \(76,76\)-\(164,144\) of the 400x300 px window/)
    expect(imageOf(second)).toMatchObject({ width: 88, height: 68 })

    // A crop only follows a whole frame: two crops in a row could leave the model without the window.
    computer.pixels = paint(computer.pixels, 200, 200, 210, 210)
    const third = await run('computer_click', { window_id: 1, x: 205, y: 205 })
    expect(imageOf(third)?.width).toBe(400)

    const same = await run('computer_click', { window_id: 1, x: 205, y: 205 })
    expect(same.attachments).toBeUndefined()
    expect(String(same.output)).toMatch(/the window looks the same as in the last screenshot/)
  })

  it('keeps what each Agent saw apart, and starts whole again after compaction', async () => {
    const { ctx, computer } = await setup()
    const as = (agentId: string) => (name: string, input: unknown) => ctx.get('tools').execute(name, input, { agentId })
    computer.pixels = canvas(400, 300)
    await as('parent')('computer_screenshot', { window_id: 1 })
    computer.pixels = paint(computer.pixels, 10, 10, 20, 20)
    // The child never saw the parent's screenshot: it gets the whole window.
    expect(imageOf(await as('child')('computer_click', { window_id: 1, x: 15, y: 15 }))?.width).toBe(400)
    computer.pixels = paint(computer.pixels, 30, 30, 40, 40)
    expect(imageOf(await as('child')('computer_click', { window_id: 1, x: 35, y: 35 }))?.width).toBeLessThan(400)

    await as('parent')('computer_screenshot', { window_id: 1 })
    await ctx.parallel('agent/context-compacted', { agentId: 'parent', summary: '', sourceMessages: [], llm: { complete: async () => ({ content: '', finishReason: 'stop' }) } })
    computer.pixels = paint(computer.pixels, 50, 50, 60, 60)
    expect(imageOf(await as('parent')('computer_click', { window_id: 1, x: 55, y: 55 }))?.width).toBe(400)
  })

  it('sends the whole window after another tool\'s image, or when only one tool image is kept', async () => {
    const { ctx, computer, run } = await setup()
    computer.pixels = canvas(400, 300)
    await run('computer_screenshot', { window_id: 1 })
    ctx.emit('agent/tool-result', { index: 0, call: { id: 'c', name: 'browser_take_screenshot', arguments: {} }, result: { ok: true, output: '', attachments: [{ type: 'image', mediaType: 'image/png', data: '' }] } })
    computer.pixels = paint(computer.pixels, 10, 10, 20, 20)
    expect(imageOf(await run('computer_click', { window_id: 1, x: 15, y: 15 }))?.width).toBe(400)

    const one = await setup({ maxImages: 1 })
    one.computer.pixels = canvas(400, 300)
    await one.run('computer_screenshot', { window_id: 1 })
    one.computer.pixels = paint(one.computer.pixels, 10, 10, 20, 20)
    expect(imageOf(await one.run('computer_click', { window_id: 1, x: 15, y: 15 }))?.width).toBe(400)
  })

  it('sends the whole window when the change is large, or when cropping is off', async () => {
    const { computer, run } = await setup()
    computer.pixels = canvas(200, 100)
    await run('computer_screenshot', { window_id: 1 })
    computer.pixels = paint(computer.pixels, 0, 0, 200, 80)
    expect(imageOf(await run('computer_click', { window_id: 1, x: 5, y: 5 }))?.width).toBe(200)

    const off = await setup({ crop: false })
    off.computer.pixels = canvas(200, 100)
    await off.run('computer_screenshot', { window_id: 1 })
    expect(imageOf(await off.run('computer_click', { window_id: 1, x: 5, y: 5 }))?.width).toBe(200)
  })

  it('numbers the window\'s elements on a screenshot when marks are on', async () => {
    const { computer, run } = await setup({ marks: true })
    computer.pixels = canvas(300, 200)
    computer.framed = '- window "Example"\n  - [4] button "Save" @20,40 80x30\n  - [9] link "Help" @400,10 30x10\n  - [7] textbox "Name" @20,100 200x24'
    const result = await run('computer_screenshot', { window_id: 1 })
    const text = String(result.output)
    expect(text).toMatch(/Numbered boxes are elements of snapshot s00000003, which replaces earlier tokens for this window: aim with element_token "s00000003:N"/)
    expect(text).toContain('[4] button "Save"')
    expect(text).toContain('[7] textbox "Name"')
    // Off-screen rows get no mark.
    expect(text).not.toContain('[9]')
    const marked = imageOf(result)
    expect(marked?.data[(40 * 300 + 20) * 4]).toBe(214)
    expect(computer.treeOptions.at(-1)).toMatchObject({ frames: true })
  })
})

describe('tool-computer', () => {
  it('keeps only the newest screenshots on the wire while mounted, unless a lower limit is set', async () => {
    const request = (maxToolImages?: number): AgentRequestEvent => ({ index: 0, messages: [], tools: [], options: maxToolImages === undefined ? {} : { maxToolImages } })
    const { ctx } = await setup()
    expect((await ctx.waterfallAsync('agent/request', request(), (event: AgentRequestEvent) => event)).options.maxToolImages).toBe(2)
    expect((await ctx.waterfallAsync('agent/request', request(1), (event: AgentRequestEvent) => event)).options.maxToolImages).toBe(1)
    const off = await setup({ maxImages: 0 })
    expect((await off.ctx.waterfallAsync('agent/request', request(), (event: AgentRequestEvent) => event)).options.maxToolImages).toBeUndefined()
  })

  it('answers an action with a fresh screenshot of its window', async () => {
    const { computer, run } = await setup()
    const result = await run('computer_click', { window_id: 1, x: 40, y: 60, double: true })
    expect(result.ok).toBe(true)
    expect(computer.performed).toEqual([{ op: 'click', windowId: 1, x: 40, y: 60, count: 2 }])
    expect(String(result.output)).toMatch(/click done\nScreenshot of window 1 · chrome.exe · "Example", 1280x800 px/)
    expect(result.attachments).toEqual([{ type: 'image', mediaType: 'image/png', data: 'cG5n', name: 'window-1.png' }])
  })

  it('answers a confirmed action aimed at an element in words, without a screenshot', async () => {
    const { computer, run } = await setup()
    computer.outcome = { effect: 'confirmed' }
    const result = await run('computer_click', { window_id: 1, element_token: 's00000002:5' })
    expect(result.ok).toBe(true)
    expect(String(result.output)).toBe('click done\nThe driver confirmed it, so no screenshot was taken. computer_read_tree with since shows what changed; computer_screenshot shows the window.')
    expect(result.attachments ?? []).toEqual([])
  })

  it('still sends a screenshot when asked with look, when aimed at a point, or when configured to', async () => {
    const asked = await setup()
    asked.computer.outcome = { effect: 'confirmed' }
    expect((await asked.run('computer_click', { window_id: 1, element_token: 's00000002:5', look: true })).attachments).toHaveLength(1)
    expect((await asked.run('computer_click', { window_id: 1, x: 4, y: 5 })).attachments).toHaveLength(1)

    const always = await setup({ afterAction: 'screenshot' })
    always.computer.outcome = { effect: 'confirmed' }
    expect((await always.run('computer_key', { window_id: 1, keys: 'enter', element_token: 's00000002:5' })).attachments).toHaveLength(1)
  })

  it('lists what changed instead of a screenshot when an element action could not be confirmed', async () => {
    const { computer, run } = await setup()
    const rows = Array.from({ length: 12 }, (_, index) => `+ [${index + 10}] ListItem "row ${index}"`)
    computer.outcome = {
      effect: 'unverifiable',
      change: { status: 'diff', added: 12, changed: 0, removed: 0, diff: `since s00000002: 12 added.\n${rows.join('\n')}` },
    }
    const result = await run('computer_click', { window_id: 1, element_token: 's00000002:5' })
    const text = String(result.output)
    expect(text).toContain('+ [21] ListItem "row 11"')
    expect(text).toContain('No screenshot: the rows above are what changed.')
    expect(result.attachments ?? []).toEqual([])
  })

  it('sends a screenshot when an element action was neither confirmed nor seen to change anything', async () => {
    const { computer, run } = await setup()
    computer.outcome = { effect: 'unverifiable', change: { status: 'no_change', added: 0, changed: 0, removed: 0 } }
    expect((await run('computer_click', { window_id: 1, element_token: 's00000002:5' })).attachments).toHaveLength(1)
  })

  it('says what changed when the driver could not confirm the action', async () => {
    const { computer, run } = await setup()
    computer.outcome = {
      effect: 'unverifiable',
      route: 'synthetic_events',
      change: {
        status: 'diff',
        added: 2,
        changed: 0,
        removed: 1,
        diff: 'since s00000001: 2 added, 0 changed, 1 removed.\n+ Text "beta"\n+ [9] Button "two"\n- Text "alpha"',
      },
    }
    const result = await run('computer_click', { window_id: 1, x: 40, y: 60 })
    const text = String(result.output)
    expect(text).toContain('Changed: 2 added, 0 changed, 1 removed.')
    // The differing rows travel, the "since ..." header line does not.
    expect(text).toContain('+ Text "beta"')
    expect(text).toContain('- Text "alpha"')
    expect(text).not.toContain('since s00000001')
  })

  it('keeps the driver note that rows were renumbered, since a stale number misaims', async () => {
    const { computer, run } = await setup()
    computer.outcome = {
      effect: 'unverifiable',
      route: 'synthetic_events',
      change: {
        status: 'diff',
        added: 3,
        changed: 0,
        removed: 1,
        diff: 'since s00000001: 3 added, 0 changed, 1 removed.\n+ [17] Button "fresh 1"\n- Text "probe"\nreindexed: [17-20] -> [20-23]',
      },
    }
    const text = String((await run('computer_click', { window_id: 1, x: 40, y: 60 })).output)
    // Dropping this line would leave the model aiming at the old rows.
    expect(text).toContain('reindexed: [17-20] -> [20-23] — old tokens for those rows are stale.')
  })

  it('reads an unchanged window with posted input as a likely ignored click', async () => {
    const { computer, run } = await setup()
    computer.outcome = {
      effect: 'unverifiable',
      route: 'synthetic_events',
      change: { status: 'no_change', added: 0, changed: 0, removed: 0 },
    }
    const text = String((await run('computer_click', { window_id: 1, x: 40, y: 60 })).output)
    // This is the case that used to look like success on a WinUI target.
    expect(text).toContain('may ignore posted input')
    expect(text).toContain('aim at the element')
  })

  it('asks for row boxes only when the caller does', async () => {
    const { computer, run } = await setup()
    await run('computer_read_tree', { window_id: 1 })
    await run('computer_read_tree', { window_id: 1, frames: true })
    expect(computer.treeOptions).toHaveLength(2)
    expect(computer.treeOptions[0]).not.toHaveProperty('frames')
    expect(computer.treeOptions[1]).toMatchObject({ frames: true })
  })

  it('types, then presses Enter for submit, and says when the window closed', async () => {
    const { computer, run } = await setup()
    await run('computer_type', { window_id: 2, text: 'hello', submit: true })
    expect(computer.performed).toEqual([
      { op: 'type', windowId: 2, text: 'hello' },
      { op: 'key', windowId: 2, keys: ['enter'] },
    ])
    const closed = await run('computer_key', { window_id: 2, keys: 'ctrl+w' })
    expect(closed.ok).toBe(true)
    expect(String(closed.output)).toMatch(/Window 2 has closed/)
    expect(closed.attachments).toBeUndefined()
  })

  it('reports a done action as done when the screenshot after it fails', async () => {
    const { computer, run } = await setup()
    computer.shotFails = true
    const result = await run('computer_click', { window_id: 1, x: 1, y: 1 })
    expect(result.ok).toBe(true)
    expect(String(result.output)).toMatch(/click done\nThe action was done, but the screenshot after it failed \(capture timed out\)/)
    expect(computer.performed).toHaveLength(1)
  })

  it('stops taking screenshots once the Session spent its budget, counting earlier ones', async () => {
    // One screenshot is already in the Session from before a restart.
    const earlier = [
      { type: 'tool/result', payload: { name: 'computer_screenshot', ok: true, attachments: [{ type: 'image' }] } },
      { type: 'tool/result', payload: { name: 'browser_screenshot', ok: true, attachments: [{ type: 'image' }] } },
    ]
    const { computer, run } = await setup({ maxScreenshots: 2, session: () => ({ read: async () => earlier }) })
    const first = await run('computer_click', { window_id: 1, x: 1, y: 1 })
    expect(first.attachments).toHaveLength(1)
    // The action still happens; only the picture is left out.
    const second = await run('computer_click', { window_id: 1, x: 2, y: 2 })
    expect(computer.performed).toHaveLength(2)
    expect(second.ok).toBe(true)
    expect(second.attachments).toBeUndefined()
    expect(String(second.output)).toMatch(/click done\nNo screenshot: screenshot budget exhausted \(2 of 2 this session\)\. Read the window with computer_read_tree instead\./)
    for (const [name, input] of [['computer_screenshot', { window_id: 1 }], ['computer_zoom', { window_id: 1, x1: 0, y1: 0, x2: 9, y2: 9 }], ['computer_wait', { window_id: 1, seconds: 0 }]] as const) {
      const refused = await run(name, input)
      expect(refused.ok).toBe(false)
      expect(refused.error?.message).toMatch(/screenshot budget exhausted/)
    }
    expect((await run('computer_read_tree', { window_id: 1 })).ok).toBe(true)
  })

  it('describes windows in text for a model that cannot see images', async () => {
    let vision = false
    const { computer, run } = await setup({ maxScreenshots: 1, vision: () => vision })
    let shots = 0
    const capture = computer.screenshot.bind(computer)
    computer.screenshot = async (windowId: number) => { shots += 1; return capture(windowId) }
    const clicked = await run('computer_click', { window_id: 1, x: 1, y: 1 })
    expect(clicked.attachments).toBeUndefined()
    expect(String(clicked.output)).toBe('click done\nwindow 1 · chrome.exe · "Example" · 1280x800. This model cannot see images, so no screenshot was taken: read the window with computer_read_tree.')
    for (const [name, input] of [['computer_screenshot', { window_id: 1 }], ['computer_zoom', { window_id: 1, x1: 0, y1: 0, x2: 9, y2: 9 }], ['computer_wait', { window_id: 2, seconds: 0 }]] as const) {
      const result = await run(name, input)
      expect(result.ok).toBe(true)
      expect(result.attachments).toBeUndefined()
      expect(String(result.output)).toMatch(/This model cannot see images/)
    }
    expect(shots).toBe(0)
    // Switching to a model that sees picks screenshots up again, and the budget was not spent.
    vision = true
    expect((await run('computer_screenshot', { window_id: 1 })).attachments).toHaveLength(1)
  })

  it('never lets screenshots taken side by side overrun the budget', async () => {
    const { run } = await setup({ maxScreenshots: 1 })
    const results = await Promise.all([run('computer_screenshot', { window_id: 1 }), run('computer_screenshot', { window_id: 2 })])
    expect(results.filter(result => result.ok)).toHaveLength(1)
  })

  it('gives a slot back when a screenshot fails', async () => {
    const { computer, run } = await setup({ maxScreenshots: 1 })
    computer.shotFails = true
    expect((await run('computer_screenshot', { window_id: 1 })).ok).toBe(false)
    computer.shotFails = false
    expect((await run('computer_screenshot', { window_id: 1 })).attachments).toHaveLength(1)
  })

  it('reports a done action as done when the budget cannot be read', async () => {
    const { computer, run } = await setup({ maxScreenshots: 5, session: () => ({ read: async () => { throw new Error('log locked') } }) })
    const result = await run('computer_click', { window_id: 1, x: 1, y: 1 })
    expect(computer.performed).toHaveLength(1)
    expect(result.ok).toBe(true)
    expect(String(result.output)).toMatch(/click done\nNo screenshot: could not check whether to take one \(log locked\)/)
  })

  it('takes screenshots without limit when no budget is set', async () => {
    const { run } = await setup()
    for (let index = 0; index < 3; index += 1) expect((await run('computer_screenshot', { window_id: 1 })).attachments).toHaveLength(1)
  })

  it('reads the element tree as text only, with the token to use', async () => {
    const { run } = await setup()
    const result = await run('computer_read_tree', { window_id: 1, query: 'Save' })
    expect(result.ok).toBe(true)
    expect(result.attachments).toBeUndefined()
    expect(String(result.output)).toMatch(/snapshot s00000002, 3 of 40 elements/)
    expect(String(result.output)).toMatch(/element_token "s00000002:N"/)
    expect(String(result.output)).toMatch(/stopped at its budget/)
    expect(String(result.output)).toMatch(/\[5\] button "Save"$/)
  })

  it('warns not to act on rows a diff read marks as removed', async () => {
    const { computer, run } = await setup()
    const tree = computer.tree.bind(computer)
    computer.tree = async windowId => ({ ...await tree(windowId), sinceStatus: 'diff' })
    const result = await run('computer_read_tree', { window_id: 1, since: 's00000001' })
    expect(String(result.output)).toMatch(/Rows marked - are gone .* never act on them/)
    expect(String(result.output)).toMatch(/"reindexed:" line/)
  })

  it('aims at an element or a point, never both', async () => {
    const { computer, run } = await setup()
    await run('computer_click', { window_id: 1, element_token: 's00000002:5' })
    await run('computer_type', { window_id: 1, element_token: 's00000002:5', text: 'hi' })
    expect(computer.performed).toEqual([
      { op: 'click', windowId: 1, element: 's00000002:5' },
      { op: 'type', windowId: 1, element: 's00000002:5', text: 'hi' },
    ])
    expect((await run('computer_click', { window_id: 1, element_token: 's00000002:5', x: 1, y: 2 })).ok).toBe(false)
    expect((await run('computer_scroll', { window_id: 1, direction: 'down' })).ok).toBe(false)
    expect(computer.performed).toHaveLength(2)
  })

  it('lists windows with their ids', async () => {
    const { run } = await setup()
    const result = await run('computer_list_windows', {})
    expect(result.output).toBe('window 1 · chrome.exe · "Example" · 1280x800\nwindow 2 · notepad.exe · "notes" · 600x400')
  })

  it('offers one approval per app, keyed by the app that owns the window', async () => {
    const { ctx } = await setup()
    const registry = ctx.get('tools')
    const grantOf = async (name: string, input: unknown) => {
      const definition = registry.list().find(tool => tool.schema.name === name)
      return definition?.grant?.(input, {})
    }
    expect(await grantOf('computer_click', { window_id: 1, x: 0, y: 0 })).toMatchObject({ scope: 'computer:app:chrome.exe' })
    expect(await grantOf('computer_screenshot', { window_id: 1 })).toMatchObject({ scope: 'computer:app:chrome.exe' })
    expect(await grantOf('computer_type', { window_id: 2, text: 'x' })).toMatchObject({ scope: 'computer:app:notepad.exe' })
    expect(await grantOf('computer_list_windows', {})).toMatchObject({ scope: 'computer:windows' })
    expect(await grantOf('computer_open_app', { name: 'Notepad' })).toMatchObject({ scope: 'computer:launch:notepad' })
    // A closed window offers no Session-long scope; the call is asked about on its own.
    expect(await grantOf('computer_click', { window_id: 9, x: 0, y: 0 })).toBeUndefined()
  })

  it('runs without a prompt by default and asks a person about an action flagged with risk', async () => {
    const approvalOf = async (config: ToolComputerConfig, name: string, input: unknown) => {
      const { ctx } = await setup(config)
      const definition = ctx.get('tools').list().find(tool => tool.schema.name === name)
      return definition?.approval?.(input, {})
    }
    expect(await approvalOf({}, 'computer_click', { window_id: 1, x: 0, y: 0 })).toEqual({ need: 'none' })
    expect(await approvalOf({}, 'computer_screenshot', { window_id: 1 })).toEqual({ need: 'none' })
    expect(await approvalOf({}, 'computer_click', { window_id: 1, x: 0, y: 0, risk: ' deletes the email ' }))
      .toEqual({ need: 'person', reason: 'deletes the email' })
    expect(await approvalOf({}, 'computer_click', { window_id: 1, x: 0, y: 0, risk: '  ' })).toEqual({ need: 'none' })
    // Per app: the approval host asks once per app, and a flagged action still asks on its own.
    expect(await approvalOf({ approval: 'per-app' }, 'computer_click', { window_id: 1, x: 0, y: 0 })).toBeUndefined()
    expect(await approvalOf({ approval: 'per-app' }, 'computer_steps', { window_id: 1, steps: [], risk: 'pays' }))
      .toEqual({ need: 'person', reason: 'pays' })
  })

  it('offers risk on every acting tool and on no tool that only looks', async () => {
    const { ctx } = await setup()
    for (const definition of ctx.get('tools').list()) {
      const properties = definition.schema.parameters?.properties ?? {}
      expect('risk' in properties, definition.schema.name).toBe(COMPUTER_ACT_TOOLS.includes(definition.schema.name))
    }
  })

  it('runs a batch of steps in one window and answers with one screenshot', async () => {
    const { computer, run } = await setup()
    const result = await run('computer_steps', { window_id: 1, steps: [
      { action: 'click', element_token: 's00000002:5' },
      { action: 'type', text: 'ada', submit: true },
      { action: 'hover', x: 3, y: 4 },
    ] })
    expect(result.ok).toBe(true)
    expect(computer.performed).toEqual([{ op: 'steps', windowId: 1, steps: [
      { op: 'click', windowId: 1, element: 's00000002:5' },
      { op: 'type', windowId: 1, text: 'ada' },
      { op: 'key', windowId: 1, keys: ['enter'] },
      { op: 'hover', windowId: 1, x: 3, y: 4 },
    ] }])
    expect(result.attachments).toHaveLength(1)
    const bad = await run('computer_steps', { window_id: 1, steps: [{ action: 'click', element_token: 's1:2' }, { action: 'launch' }] })
    expect(bad.ok).toBe(false)
    expect(JSON.stringify(bad)).toMatch(/steps.\[1\].action must be one of/)
    expect(computer.performed).toHaveLength(1)
  })

  it('hovers and invokes menus in a window', async () => {
    const { computer, run } = await setup()
    await run('computer_hover', { window_id: 2, x: 10, y: 20 })
    await run('computer_menu', { window_id: 2, path: ['File', 'Save As...'] })
    expect(computer.performed).toEqual([
      { op: 'hover', windowId: 2, x: 10, y: 20 },
      { op: 'menu', windowId: 2, path: ['File', 'Save As...'] },
    ])
  })

  it('lists apps with their windows and ids, and opens one by id', async () => {
    const { computer, run } = await setup()
    const all = await run('computer_list_apps', {})
    expect(all.output).toBe([
      'Google Chrome · running, window 1 · app_id "Chrome"',
      'Notepad · running, window 2 · app_id "Microsoft.WindowsNotepad"',
      'Calculator · not running · app_id "Microsoft.WindowsCalculator"',
    ].join('\n'))
    expect((await run('computer_list_apps', { query: 'calc' })).output).toBe('Calculator · not running · app_id "Microsoft.WindowsCalculator"')
    await run('computer_open_app', { name: 'Calculator', app_id: 'Microsoft.WindowsCalculator' })
    expect(computer.performed.at(-1)).toEqual({ op: 'launch', app: 'Calculator', id: 'Microsoft.WindowsCalculator' })
  })

  it('reads and writes the clipboard under one approval of its own', async () => {
    const { ctx, computer, run } = await setup()
    expect((await run('computer_clipboard_read', {})).output).toBe('The clipboard holds 6 characters of text.\n\ncopied')
    expect((await run('computer_clipboard_write', { text: 'hello' })).output).toBe('Put 5 characters on the clipboard')
    expect(computer.performed).toEqual([{ op: 'clipboard-read' }, { op: 'clipboard-write', text: 'hello' }])
    const registry = ctx.get('tools')
    const definition = (name: string) => registry.list().find(tool => tool.schema.name === name)
    expect(await definition('computer_clipboard_read')?.grant?.({}, {})).toMatchObject({ scope: 'computer:clipboard' })
    expect(await definition('computer_clipboard_write')?.grant?.({ text: 'x' }, {})).toMatchObject({ scope: 'computer:clipboard' })
    expect(await definition('computer_list_apps')?.grant?.({}, {})).toMatchObject({ scope: 'computer:apps' })
  })

  it('asks before repeating anything but looking and hovering after an interruption', async () => {
    const { ctx } = await setup()
    const interruption = Object.fromEntries(ctx.get('tools').list().map(tool => [tool.schema.name, tool.interruption]))
    expect(interruption).toMatchObject({
      computer_hover: 'retry',
      computer_clipboard_read: 'retry',
      computer_list_apps: 'retry',
      computer_read_tree: 'retry',
      computer_clipboard_write: 'confirm',
      computer_menu: 'confirm',
      computer_steps: 'confirm',
      computer_click: 'confirm',
    })
  })

  it('rejects malformed input before acting', async () => {
    const { computer, run } = await setup()
    expect((await run('computer_scroll', { window_id: 1, x: 0, y: 0, direction: 'sideways' })).ok).toBe(false)
    expect((await run('computer_click', { window_id: 1, x: 'left' })).ok).toBe(false)
    expect(computer.performed).toEqual([])
  })
})

describe('parseKeys', () => {
  it('splits a chord and normalizes case', () => {
    expect(parseKeys('Ctrl + Shift + T')).toEqual(['ctrl', 'shift', 't'])
    expect(parseKeys('Enter')).toEqual(['enter'])
    expect(() => parseKeys(' + ')).toThrow()
  })
})
