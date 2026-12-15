import { describe, expect, it } from 'vitest'

import { Context } from '@tnega/core'
import {
  BrowserError,
  BrowserService,
  type BrowserAction,
  type BrowserActionResult,
  type BrowserScreenshot,
  type BrowserSnapshot,
  type BrowserTree,
  type BrowserTreeChild,
} from '@tnega/browser'
import { tools, type ToolsService } from '@tnega/tools'

import { toolBrowser, type ToolBrowserConfig } from '../src/index.js'

/** A page with a counter: each click on "Add" adds one list item. */
class CounterPage extends BrowserService {
  items = 0
  reads = 0

  url = 'https://example.test/'
  page() { return { url: this.url, title: 'Counter' } }
  tabs() { return [{ id: 't1', url: this.url, title: 'Counter', active: true }] }

  protected async runAction(action: BrowserAction): Promise<BrowserActionResult> {
    if ('ref' in action && action.ref === 'gone') throw new Error('ref gone is not on the page')
    if ('ref' in action && action.ref === 'denied') throw new BrowserError('BROWSER_DENIED', 'not on this site')
    // The Help link leads to another site.
    if (action.op === 'click' && action.ref === 'help') this.url = 'https://elsewhere.test/help'
    if (action.op === 'click' && action.ref === 'add') this.items += 1
    return this.page()
  }

  async snapshot(): Promise<BrowserSnapshot> { return { ...this.page(), snapshot: '', truncated: false } }

  async tree(): Promise<BrowserTree> {
    this.reads += 1
    const items: BrowserTreeChild[] = Array.from({ length: this.items }, (_, index) => ({ role: 'listitem', text: `Item ${index + 1}`, children: [] }))
    return {
      ...this.page(),
      viewport: { width: 800, height: 600 },
      scrollY: 0,
      pageHeight: 600,
      nodes: [
        { role: 'heading', name: 'Counter', level: 1, ref: 'h', children: [] },
        { role: 'button', name: 'Add', ref: 'add', children: [] },
        { role: 'paragraph', ref: 'intro', children: ['Press Add to add an item. ', { role: 'link', name: 'Help', ref: 'help', url: '/help', children: [] }] },
        { role: 'list', ref: 'list', children: items },
      ],
    }
  }

  async screenshot(): Promise<BrowserScreenshot> { return { ...this.page(), mediaType: 'image/jpeg', data: '' } }
  console() { return [] }
  network() { return [] }
  async evaluate() { return undefined }
}

async function mount(config: ToolBrowserConfig = {}) {
  const ctx = new Context()
  await ctx.plugin(tools)
  const page = new CounterPage(ctx)
  await ctx.plugin(toolBrowser, config)
  const registry: ToolsService = ctx.get('tools')
  const call = async (name: string, input: unknown = {}): Promise<string> => {
    const result = await registry.execute(name, input, {})
    if (!result.ok) throw new Error(`${name}: ${result.error?.message}`)
    return String(result.output)
  }
  return { page, registry, call }
}

describe('tool-browser', () => {
  it('stops a batch when a step leaves the site the call was approved on', async () => {
    const { page, call } = await mount()
    const result = await call('browser_steps', { steps: [{ action: 'click', ref: 'help' }, { action: 'press', key: 'Enter' }, { action: 'click', ref: 'add' }] })
    expect(result).toContain('1. click help: done\nThe page moved from https://example.test to https://elsewhere.test; steps 2 to 3 did not run.')
    expect(page.items).toBe(0)
  })

  it('runs several steps with one view at the end, and stops at the first that fails', async () => {
    const { page, call } = await mount()
    await call('browser_snapshot')
    const readsBefore = page.reads
    const done = await call('browser_steps', { steps: [{ action: 'click', ref: 'add' }, { action: 'click', ref: 'add' }, { action: 'press', key: 'Enter' }] })
    expect(done).toContain('1. click add: done\n2. click add: done\n3. press Enter: done')
    expect(done).toContain('+ Item 1\n+ Item 2')
    expect(page.reads - readsBefore).toBe(1)

    const failed = await call('browser_steps', { steps: [{ action: 'click', ref: 'add' }, { action: 'click', ref: 'gone' }, { action: 'click', ref: 'add' }] })
    expect(failed).toContain('2. click gone: failed: ref gone is not on the page\nSteps 3 to 3 did not run.')
    expect(page.items).toBe(3)
    await expect(call('browser_steps', { steps: [{ action: 'fly' }] })).rejects.toThrow(/must be one of click/)
    await expect(call('browser_steps', { steps: [{ action: 'click', ref: 'denied' }] })).rejects.toThrow(/not on this site/)
    // Leaving the page mid-batch would dodge the approval judged on its address.
    await expect(call('browser_steps', { steps: [{ action: 'navigate', url: 'https://bank.example' }] })).rejects.toThrow(/must be one of click/)
  })

  it('answers an action with what changed, not the page again', async () => {
    const { call } = await mount()
    const first = await call('browser_click', { ref: 'add' })
    expect(first).toContain('Page:\n[h] heading "Counter" [level=1]\n[add] button "Add"')
    const second = await call('browser_click', { ref: 'add' })
    expect(second).toContain('Changed in the page since the last view (- gone, + new):\n+ Item 2')
    expect(second).not.toContain('button "Add"')
    expect(await call('browser_press_key', { key: 'Tab' })).toContain('No change in the page.')
  })

  it('shows the page afresh on browser_snapshot, and every time with observe: page', async () => {
    const { call } = await mount({ observe: 'page' })
    await call('browser_click', { ref: 'add' })
    expect(await call('browser_click', { ref: 'add' })).toContain('Page:\n')
    expect(await call('browser_snapshot')).toContain('Item 2')
  })

  it('reads nothing after an action with observe: none, and with the old snapshotAfterAction: false', async () => {
    for (const config of [{ observe: 'none' as const }, { snapshotAfterAction: false }]) {
      const { page, call } = await mount(config)
      expect(await call('browser_click', { ref: 'add' })).toBe('URL: https://example.test/\nTitle: Counter')
      expect(page.reads).toBe(0)
    }
  })

  it('finds and reads anywhere on the page, and refuses a ref the page does not have', async () => {
    const { registry, call } = await mount()
    expect(await call('browser_find', { text: 'press add' })).toContain('[intro] paragraph: Press Add to add an item. Help')
    expect(await call('browser_read', { ref: 'intro' })).toBe('https://example.test/, intro:\nPress Add to add an item.\n[help] link "Help" </help>')
    const missing = await registry.execute('browser_read', { ref: 'gone' }, {})
    expect(missing.ok).toBe(false)
    expect(missing.error?.message).toContain('ref gone is not on the page any more')
  })
})
