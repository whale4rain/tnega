// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopBrowserState } from '../../lib/desktop-browser'
import { BrowserView } from './BrowserView'

let publish: ((state: DesktopBrowserState) => void) | undefined
const navigate = vi.fn()
const command = vi.fn()

beforeEach(() => {
  publish = undefined
  navigate.mockReset()
  command.mockReset()
  // The live stream is not under test; keep it pending.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
  vi.stubGlobal('tnegaDesktop', {
    browser: {
      setBounds: () => {},
      navigate,
      command,
      onState: (listener: (state: DesktopBrowserState) => void) => { publish = listener; return () => {} },
      onReveal: () => () => {},
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const page = (url: string, loading = false): DesktopBrowserState => ({ url, title: '', loading, canGoBack: false, canGoForward: false })

it('keeps the typed address and shows progress until the page gets there', () => {
  const view = render(createElement(BrowserView, {}))
  act(() => publish?.(page('https://example.com/')))
  const input = view.getByRole('textbox', { name: 'Address' }) as HTMLInputElement
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: 'localhost:5173' } })
  fireEvent.submit(input.closest('form')!)
  fireEvent.blur(input)

  expect(navigate).toHaveBeenCalledWith('localhost:5173')
  expect(input.value).toBe('localhost:5173')
  expect(view.getByRole('progressbar', { name: 'Loading' })).toBeTruthy()

  // Still loading the old page: the typed address stays.
  act(() => publish?.(page('https://example.com/', true)))
  expect(input.value).toBe('localhost:5173')

  act(() => publish?.(page('http://localhost:5173/', true)))
  expect(input.value).toBe('http://localhost:5173/')
  expect(view.getByRole('progressbar', { name: 'Loading' })).toBeTruthy()

  act(() => publish?.(page('http://localhost:5173/', false)))
  expect(view.queryByRole('progressbar')).toBeNull()
})

it('zooms the desktop page from the toolbar and shows its zoom', () => {
  const view = render(createElement(BrowserView, {}))
  act(() => publish?.({ ...page('https://example.com/'), zoom: 1.25 }))
  expect(view.getByRole('button', { name: 'Zoom 125%, reset to 100%' }).textContent).toBe('125%')
  fireEvent.click(view.getByRole('button', { name: 'Zoom in' }))
  fireEvent.click(view.getByRole('button', { name: 'Zoom out' }))
  fireEvent.click(view.getByRole('button', { name: 'Zoom 125%, reset to 100%' }))
  expect(command.mock.calls.map(call => call[0])).toEqual(['state', 'zoom-in', 'zoom-out', 'zoom-reset'])
})

describe('in a web page', () => {
  const posts: Array<{ path: string; body: unknown }> = []
  let push: ((event: unknown) => void) | undefined

  beforeEach(() => {
    vi.unstubAllGlobals()
    posts.length = 0
    vi.stubGlobal('ResizeObserver', undefined)
    vi.stubGlobal('fetch', vi.fn((path: string, init?: { body?: string }) => {
      if (path.startsWith('/api/browser/live')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            push = event => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
          },
        })
        return Promise.resolve(new Response(body, { status: 200 }))
      }
      posts.push({ path, body: init?.body ? JSON.parse(init.body) : undefined })
      return Promise.resolve(new Response('{}', { status: 200 }))
    }))
  })

  it('says when the agent fixed the page size and fits it back', async () => {
    const view = render(createElement(BrowserView, {}))
    await vi.waitFor(() => expect(push).toBeDefined())
    act(() => push?.({ type: 'tabs', tabs: [{ id: 't1', url: 'https://example.com/', title: 'Example', active: true, size: { width: 375, height: 812 } }] }))
    await vi.waitFor(() => expect(view.getByText('The agent set this page to 375 × 812.')).toBeTruthy())
    fireEvent.click(view.getByRole('button', { name: 'Fit to panel' }))
    expect(posts.some(post => post.path === '/api/browser/fit')).toBe(true)
  })

  it('zooms with Ctrl+wheel instead of scrolling, and Shift+wheel scrolls sideways', async () => {
    const view = render(createElement(BrowserView, {}))
    // Hidden until the first frame, so found by its text alternative.
    const image = view.getByAltText('Agent browser page')
    const zoomIn = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true })
    act(() => { image.dispatchEvent(zoomIn) })
    expect(zoomIn.defaultPrevented).toBe(true)
    expect(view.getByRole('button', { name: 'Zoom 110%, reset to 100%' })).toBeTruthy()
    expect(posts.some(post => post.path === '/api/browser/input')).toBe(false)

    act(() => { image.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, shiftKey: true, bubbles: true, cancelable: true })) })
    await vi.waitFor(() => expect(posts.find(post => post.path === '/api/browser/input')?.body).toMatchObject({ kind: 'wheel', deltaX: 100, deltaY: 0 }))
  })
})
