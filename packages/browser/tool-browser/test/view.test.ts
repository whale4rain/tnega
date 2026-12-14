import { describe, expect, it } from 'vitest'

import type { BrowserTree, BrowserTreeChild, BrowserTreeNode } from '@tnega/browser'

import { findText, pageView, readRef, wholePage } from '../src/view.js'

const at = (y: number, height = 20) => ({ x: 0, y, width: 600, height })

function node(role: string, fields: Partial<BrowserTreeNode> = {}, children: BrowserTreeChild[] = []): BrowserTreeNode {
  return { role, ...fields, children }
}

function tree(nodes: BrowserTreeChild[], fields: Partial<BrowserTree> = {}): BrowserTree {
  return { url: 'https://example.test/', title: 'Example', nodes, viewport: { width: 800, height: 600 }, scrollY: 0, pageHeight: 600, ...fields }
}

/** A page far longer than the viewport: 400 paragraphs of 60 px under four sections. */
function longPage(scrollY = 0): BrowserTree {
  const nodes: BrowserTreeChild[] = []
  for (let section = 0; section < 4; section += 1) {
    nodes.push(node('heading', { name: `Section ${section}`, level: 2, ref: `h${section}`, box: at(section * 6000 - scrollY, 30) }))
    for (let index = 0; index < 100; index += 1) {
      const y = section * 6000 + 40 + index * 60 - scrollY
      nodes.push(node('paragraph', { ref: `p${section}-${index}`, box: at(y, 50) }, [`Paragraph ${section}.${index} says something long enough to be a line of its own.`]))
    }
  }
  nodes.push(node('button', { name: 'Load more', ref: 'more', box: at(24_000 - scrollY) }))
  return tree(nodes, { scrollY, pageHeight: 24_100 })
}

describe('pageView', () => {
  it('shows a small page whole, then only what changed, then that nothing did', () => {
    const before = tree([
      node('heading', { name: 'Todos', level: 1, ref: 'e1' }),
      node('textbox', { name: 'New todo', ref: 'e2' }),
      node('button', { name: 'Add', ref: 'e3' }),
      node('list', {}, [node('listitem', { text: 'one' }), node('listitem', { text: 'two' }), node('listitem', { text: 'three' })]),
    ])
    const first = pageView(before, undefined)
    expect(first.text).toContain('Page:\n[e1] heading "Todos" [level=1]\n[e2] textbox "New todo"\n[e3] button "Add"\none\ntwo\nthree')
    expect(first.text).not.toContain('Viewport:')

    const after = tree([...before.nodes.slice(0, 3), node('list', {}, [
      node('listitem', { text: 'one' }), node('listitem', { text: 'two' }), node('listitem', { text: 'three' }), node('listitem', { text: 'four' }),
    ])])
    const second = pageView(after, first.basis)
    expect(second.text).toContain('Changed in the page since the last view (- gone, + new):\n+ four')
    expect(second.text).not.toContain('button "Add"')

    expect(pageView(after, second.basis).text).toContain('No change in the page.')
  })

  it('puts a field\'s text on its line as its value, so typing and a new list item do not cancel out', () => {
    const typed = pageView(tree([node('textbox', { name: 'Todo', ref: 'e1' }, ['milk']), node('list', { ref: 'e2' })]), undefined)
    expect(typed.text).toContain('[e1] textbox "Todo" value="milk"')
    const added = pageView(tree([node('textbox', { name: 'Todo', ref: 'e1' }), node('list', { ref: 'e2' }, [node('listitem', { text: 'milk' })])]), typed.basis)
    expect(added.text).toContain('milk')
    expect(added.text).not.toContain('No change')
  })

  it('drops text inside a named element that only repeats its name, and a field\'s repeated label', () => {
    const view = pageView(tree([
      node('link', { name: 'Mount Rainier Stratovolcano in Washington', ref: 'e1' }, [node('generic', {}, ['Mount Rainier']), node('generic', {}, ['Stratovolcano in Washington'])]),
      node('combobox', { name: 'Search Wikipedia', ref: 'e2' }, ['Search Wikipedia Mount Rainier']),
      node('radio', { name: 'Small', ref: 'e3', checked: true }), node('generic', { text: 'Small' }),
    ]), undefined)
    expect(view.text).toContain('Page:\n[e1] link "Mount Rainier Stratovolcano in Washington"\n[e2] combobox "Search Wikipedia" value="Mount Rainier"\n[e3] radio "Small" [checked]')
    expect(view.text).not.toContain('[checked]\nSmall')
  })

  it('cuts a large page to the viewport and gives an outline on a new page only', () => {
    const first = pageView(longPage(), undefined)
    expect(first.text).toContain('Viewport: y 0–600 of 24100 px; more below. browser_find searches the whole page.')
    expect(first.text).toContain('Outline (browser_read with a heading\'s ref reads its section):\n  [h0] heading "Section 0"\n  [h1] heading "Section 1"')
    expect(first.text).toContain('Paragraph 0.0 says')
    expect(first.text).toContain('Paragraph 0.9 says')
    expect(first.text).not.toContain('Paragraph 0.10 says')
    expect(first.text).not.toContain('Load more')
    expect(first.text.length).toBeLessThan(2_500)

    const scrolled = pageView(longPage(3000), first.basis)
    expect(scrolled.text).toContain('In the viewport:')
    expect(scrolled.text).toContain('Paragraph 0.50 says')
    expect(scrolled.text).not.toContain('Paragraph 0.0 says')
    expect(scrolled.text).not.toContain('Outline')

    expect(pageView(longPage(3000), scrolled.basis).text).toContain('No change in the viewport.')
  })

  it('keeps nodes that draw no box of their own, such as display: contents wrappers', () => {
    const view = pageView(tree([node('main', { name: 'Docs', box: { x: 0, y: 0, width: 0, height: 0 } }, [node('paragraph', { box: at(10) }, ['Visible text inside'])])]), undefined)
    expect(view.text).toContain('Visible text inside')
  })
})

describe('wholePage', () => {
  it('cuts at the limit and points at search and reads, not at scrolling', () => {
    const text = wholePage(longPage(), 2_000)
    expect(text.length).toBeLessThan(2_300)
    expect(text).toMatch(/cut at 2000 of \d+ characters; browser_find or browser_read reach the rest/u)
    expect(text).not.toContain('scroll')
  })
})

describe('findText', () => {
  it('matches text a page splits into many nodes, and returns the block around it', () => {
    const signature = node('term', { ref: 'e40', box: at(9000) }, [
      'os.', node('strong', { text: 'makedirs' }), '(', node('emphasis', { text: 'name' }), ',', node('emphasis', { text: 'mode' }), '=', node('emphasis', { text: '0o777' }), ', exist_ok=False)',
    ])
    const page = tree([node('heading', { name: 'Files', level: 2, ref: 'e1', box: at(0) }), signature], { pageHeight: 20_000 })
    const result = findText(page, 'makedirs(name, mode=', 10)
    expect(result).toContain('1 match for "makedirs(name, mode=".')
    expect(result).toContain('[e40] term (below the viewport): os. makedirs ( name , mode = 0o777 , exist_ok=False)')
  })

  it('returns an element to act on directly, and says when nothing matches', () => {
    const page = longPage()
    expect(findText(page, 'load more', 10)).toContain('[more] button (below the viewport): Load more')
    expect(findText(page, 'nowhere to be found', 10)).toBe('No match for "nowhere to be found" on https://example.test/.')
  })

  it('points at a small link deep in a table, not the table around it', () => {
    const rows = Array.from({ length: 5 }, (_, index) => node('row', {}, [node('cell', {}, [`Story ${index} with a title long enough to matter, posted an hour ago by someone`])]))
    const page = tree([node('table', { ref: 't' }, [node('rowgroup', { ref: 'g' }, [...rows, node('row', {}, [node('cell', {}, [node('link', { name: 'More', ref: 'm' }, ['More'])])])])])])
    expect(findText(page, 'more', 10)).toContain('1 match for "more".')
    expect(findText(page, 'more', 10)).toContain('[m] link: More')
  })

  it('limits the matches it lists', () => {
    const result = findText(longPage(), 'says something', 3)
    expect(result).toContain('400 matches')
    expect(result).toContain('… 397 more; search for something more exact')
  })
})

describe('readRef', () => {
  it('reads a heading\'s whole section, up to the next heading of its level', () => {
    const body = readRef(longPage(), 'h1') ?? ''
    expect(body.startsWith('[h1] heading "Section 1" [level=2]')).toBe(true)
    expect(body).toContain('Paragraph 1.0 says')
    expect(body).toContain('Paragraph 1.99 says')
    expect(body).not.toContain('Section 2')
  })

  it('reads one block with its link addresses, and knows no unknown ref', () => {
    const page = tree([node('paragraph', { ref: 'e5' }, ['See ', node('link', { name: 'the guide', ref: 'e6', url: '/guide' }), ' for more.'])])
    expect(readRef(page, 'e5')).toBe('See\n[e6] link "the guide" </guide>\nfor more.')
    expect(readRef(page, 'e99')).toBeUndefined()
  })

  it('cuts a long read', () => {
    expect(readRef(longPage(), 'h0', 500)).toContain('cut at 500 characters; read a smaller block')
  })
})
