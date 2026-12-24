// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { COMPOSER_INSERT, type ComposerInsert } from '../lib/browser-live'
import { SelectionAsk } from './SelectionAsk'

const rect = { top: 200, bottom: 220, left: 100, right: 300, width: 200, height: 20, x: 100, y: 200, toJSON: () => ({}) }

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => setTimeout(() => run(0), 0))
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [rect] })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => rect })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.getSelection()?.removeAllRanges()
})

function Chat() {
  const scope = useRef<HTMLDivElement>(null)
  return createElement('div', { ref: scope, className: 'conv-scroll' },
    createElement('div', { className: 'agent-body' }, createElement('p', null, 'Release a tnega preview with the new interface.')),
    createElement(SelectionAsk, { scope }))
}

async function selectAndOpen(view: ReturnType<typeof render>) {
  const words = view.getByText('Release a tnega preview with the new interface.')
  const text = words.firstChild
  if (!text) throw new Error('no text')
  const range = document.createRange()
  range.setStart(text, 10)
  range.setEnd(text, 23)
  window.getSelection()?.addRange(range)
  fireEvent.mouseUp(words)
  const start = await view.findByRole('button', { name: 'Ask tnega' })
  fireEvent.click(start)
  return view.getByRole('textbox', { name: 'Ask about the selected words' })
}

function listen(): ComposerInsert[] {
  const seen: ComposerInsert[] = []
  window.addEventListener(COMPOSER_INSERT, event => {
    if (event instanceof CustomEvent) seen.push(event.detail)
  })
  return seen
}

it('adds the quote and the question to the message with Enter', async () => {
  const seen = listen()
  const view = render(createElement(Chat))
  const input = await selectAndOpen(view)
  fireEvent.change(input, { target: { value: 'What changed?' } })
  act(() => { fireEvent.keyDown(input, { key: 'Enter' }) })
  expect(seen.at(-1)).toEqual({ context: { label: '“tnega preview”', text: 'About this part of your reply:\n> tnega preview' }, text: 'What changed?' })
  await waitFor(() => expect(view.queryByRole('textbox', { name: 'Ask about the selected words' })).toBeNull())
})

it('sends at once with Ctrl+Enter, and Default swaps what Enter does', async () => {
  const seen = listen()
  const view = render(createElement(Chat))
  let input = await selectAndOpen(view)
  fireEvent.change(input, { target: { value: 'Why?' } })
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true })
  expect(seen.at(-1)?.send).toBe(true)

  input = await selectAndOpen(view)
  fireEvent.click(view.getByRole('button', { name: 'Send options' }))
  expect(view.getByRole('menuitem', { name: /Send now/ }).textContent).toContain('Ctrl+Enter')
  fireEvent.click(view.getByRole('menuitem', { name: 'Default: Add to message' }))
  fireEvent.click(view.getByRole('menuitemradio', { name: 'Send now' }))
  expect(localStorage.getItem('tnega.selectionAsk.default')).toBe('send')
  expect(view.getByRole('button', { name: 'Send now' })).toBeTruthy()
  fireEvent.change(input, { target: { value: 'And then?' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(seen.at(-1)).toMatchObject({ text: 'And then?', send: true })
})

it('does not offer to ask about words outside the chat replies', async () => {
  const view = render(createElement(Chat))
  const outside = document.createElement('p')
  outside.textContent = 'Somewhere else entirely'
  document.body.append(outside)
  const range = document.createRange()
  range.selectNodeContents(outside)
  window.getSelection()?.addRange(range)
  fireEvent.mouseUp(view.container.firstElementChild ?? document.body)
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(view.queryByRole('button', { name: 'Ask tnega' })).toBeNull()
  outside.remove()
})

it('yields Escape to open dialogs and search windows instead of hijacking it', async () => {
  const view = render(createElement(Chat))
  await selectAndOpen(view)
  const dialog = document.createElement('div')
  dialog.setAttribute('role', 'dialog')
  dialog.className = 'search-window'
  document.body.append(dialog)
  const dialogEsc = vi.fn()
  window.addEventListener('keydown', dialogEsc)
  try {
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(dialogEsc).toHaveBeenCalledTimes(1)
    expect(view.queryByRole('textbox', { name: 'Ask about the selected words' })).not.toBeNull()
  } finally {
    window.removeEventListener('keydown', dialogEsc)
    dialog.remove()
  }
})

it('closes cleanly on Escape when no modal sits above it', async () => {
  const view = render(createElement(Chat))
  await selectAndOpen(view)
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => expect(view.queryByRole('textbox', { name: 'Ask about the selected words' })).toBeNull())
})

it('closes cleanly when the selected range loses its client rects', async () => {
  const view = render(createElement(Chat))
  await selectAndOpen(view)
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })
  act(() => {
    window.dispatchEvent(new Event('resize'))
  })
  await waitFor(() => expect(view.queryByRole('textbox', { name: 'Ask about the selected words' })).toBeNull())
})

it('flips the options menu upward when placed above the selection', async () => {
  const view = render(createElement(Chat))
  await selectAndOpen(view)
  fireEvent.click(view.getByRole('button', { name: 'Send options' }))
  const menu = view.getByRole('menu', { name: 'Send options' })
  expect(menu.className).toContain('side-top')
})
