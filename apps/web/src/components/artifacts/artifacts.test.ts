// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { COMPOSER_INSERT, type ComposerInsert } from '../../lib/browser-live'
import { addedWords, libraryApi, type LibraryArtifact } from '../../lib/library-api'
import { LinkContext } from '../../lib/links'
import { ReplyOutputs } from '../ReplyOutputs'
import { artifactFileName, describePart, plainText } from './ArtifactBody'
import { ArtifactPanel, commentRequest } from './ArtifactPanel'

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
