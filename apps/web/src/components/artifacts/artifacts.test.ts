// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { COMPOSER_INSERT, type ComposerInsert } from '../../lib/browser-live'
import { addedWords, libraryApi, type LibraryArtifact } from '../../lib/library-api'
import { LinkContext } from '../../lib/links'
import { ReplyOutputs } from '../ReplyOutputs'
import { artifactFileName, describePart, plainText } from './ArtifactBody'
import { ArtifactFull, changeContext } from './ArtifactFull'
import { ArtifactPanel, commentRequest } from './ArtifactPanel'
import { ArtifactsPage } from './ArtifactsPage'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const stored = (versions: number): LibraryArtifact => ({ id: 'a1', title: 'Cost report', createdAt: '', updatedAt: String(versions),
  versions: Array.from({ length: versions }, (_, index) => ({ version: index + 1, hash: `h${index}`, size: 1, mediaType: 'text/markdown', at: new Date().toISOString(), by: 'agent' as const, note: `Change ${index + 1}` })) })

const artifact = { id: 'a1', title: 'Cost report', version: 2, mediaType: 'text/html' }

it('shows one card per artifact in a turn, and opens it by id', async () => {
  vi.spyOn(libraryApi, 'item').mockResolvedValue({ ...stored(2), versions: stored(2).versions.map(version => ({ ...version, mediaType: 'text/html' })) })
  const onOpen = vi.fn()
  render(createElement(LinkContext.Provider, { value: { workspace: '/w' } }, createElement(ReplyOutputs, {
    items: [{ kind: 'artifact', id: 'c1', artifact: { ...artifact, version: 1 } }, { kind: 'artifact', id: 'c2', artifact }],
    onOpenArtifact: onOpen,
    answerable: false,
  })))
  const cards = screen.getAllByRole('button', { name: /^Open Cost report/ })
  expect(cards).toHaveLength(1)
  expect(cards[0]?.getAttribute('aria-label')).toMatch(/Page · v2/)
  const card = await screen.findByRole('button', { name: /updated now/ })
  fireEvent.click(card)
  expect(onOpen).toHaveBeenCalledWith('a1', 'Cost report')
})

it('pins a numbered comment on a part and sends it to the composer as a request', async () => {
  vi.spyOn(libraryApi, 'item').mockResolvedValue(stored(2))
  vi.spyOn(libraryApi, 'text').mockResolvedValue('# Cost report\n\nDefault to Flash.')
  const sent: ComposerInsert[] = []
  const listen = (event: Event) => { if (event instanceof CustomEvent) sent.push(event.detail) }
  window.addEventListener(COMPOSER_INSERT, listen)
  try {
    render(createElement(ArtifactPanel, { workspace: '/w', id: 'a1', visible: true }))
    expect(await screen.findByRole('button', { name: 'Version 2 of 2' })).toBeTruthy()
    const words = await screen.findByText('Default to Flash.')
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
    fireEvent.click(words)
    const note = screen.getByRole('textbox', { name: 'Comment 1 on “Default to Flash.”' })
    fireEvent.change(note, { target: { value: 'Say why.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send to tnega' }))
    expect(sent).toEqual([{ context: { label: 'Comment 1 on Cost report', text: 'On “Cost report” (v2), “Default to Flash.”: Say why.' } }])
    expect(screen.queryByRole('group', { name: 'Comment 1' })).toBeNull()
  } finally {
    window.removeEventListener(COMPOSER_INSERT, listen)
  }
})

it('marks only the words a version added', () => {
  const parts = addedWords('Default to Flash.', 'Default to Flash and V4 Pro for reviews.')
  expect(parts.filter(part => part.added).map(part => part.text.trim()).join(' ')).toBe('Flash and V4 Pro for reviews.')
  expect(parts.map(part => part.text).join('')).toBe('Default to Flash and V4 Pro for reviews.')
})

it('reads a page as its words, and names the part a person pointed at', () => {
  const page = '<html><head><style>p{}</style></head><body><h1>Title</h1><p>One  two</p><script>x()</script></body></html>'
  expect(plainText(page, 'text/html')).toBe('Title\n\nOne two')
  document.body.innerHTML = '<figure><svg><rect id="bar"/></svg></figure><p id="p">Default to Flash</p>'
  expect(describePart(document.getElementById('bar'))).toBe('the chart')
  expect(describePart(document.getElementById('p'))).toBe('“Default to Flash”')
})

it('words a comment as a request for the next version', () => {
  expect(commentRequest('Cost report', 3, { part: 'the chart', text: ' Add time taken. ' })).toBe('On “Cost report” (v3), the chart: Add time taken.')
  expect(artifactFileName('Cost: report?', 'text/html')).toBe('Cost report.html')
})

it('lists every folder’s artifacts newest first and filters them by kind', async () => {
  const page = { ...stored(1), id: 'p', title: 'Cost page', updatedAt: '2026-12-16T10:00:00Z', versions: stored(1).versions.map(v => ({ ...v, mediaType: 'text/html' })) }
  const doc = { ...stored(1), id: 'd', title: 'Release notes', updatedAt: '2026-12-16T11:00:00Z' }
  vi.spyOn(libraryApi, 'list').mockImplementation(async workspace => ({ artifacts: workspace === '/a' ? [page] : [doc] }))
  const onOpen = vi.fn()
  render(createElement(ArtifactsPage, { workspaces: ['/a', '/b'], folderName: (path: string) => path.slice(1), sidebarOpen: true, onToggleSidebar: () => undefined, onOpen }))
  const tiles = await screen.findAllByRole('button', { name: /, (Page|Doc) · / })
  expect(tiles.map(tile => tile.getAttribute('aria-label')?.split(',')[0])).toEqual(['Release notes', 'Cost page'])
  fireEvent.click(screen.getByRole('radio', { name: 'Pages' }))
  expect(screen.getAllByRole('button', { name: /, Page · / })).toHaveLength(1)
  expect(screen.queryByRole('button', { name: /^Release notes/ })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /^Cost page/ }))
  expect(onOpen).toHaveBeenCalledWith('/a', 'p', 'Cost page')
})

it('sends a change asked in the full view to the task that made it', async () => {
  vi.spyOn(libraryApi, 'item').mockResolvedValue({ ...stored(3), sessionId: 's1' })
  vi.spyOn(libraryApi, 'text').mockResolvedValue('# Cost report')
  const onAsk = vi.fn()
  render(createElement(ArtifactFull, { workspace: '/w', id: 'a1', taskTitle: () => 'Compare model costs', sidebarOpen: true, onToggleSidebar: () => undefined, onBack: () => undefined, onAsk }))
  const input = await screen.findByRole('textbox', { name: 'Ask for a change to this doc' })
  expect(screen.getByRole('radio', { name: 'Changes from v2' })).toBeTruthy()
  fireEvent.change(input, { target: { value: 'Add a chart' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send' }))
  expect(onAsk).toHaveBeenCalledWith({ artifactId: 'a1', title: 'Cost report', version: 3, sessionId: 's1', text: 'Add a chart' })
  expect(changeContext({ artifactId: 'a1', title: 'Cost report', version: 3 })).toMatch(/artifact_id a1, now v3/)
})
