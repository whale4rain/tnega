// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { trackViewport, type ViewportHost, type ViewportSource } from './viewport'

function fakes(innerHeight = 844) {
  const listeners = new Map<string, Set<() => void>>()
  const on = (type: string, listener: () => void) => {
    const set = listeners.get(type) ?? new Set()
    set.add(listener)
    listeners.set(type, set)
  }
  const off = (type: string, listener: () => void) => listeners.get(type)?.delete(listener)
  const scrolls: Array<[number, number]> = []
  const source = { height: innerHeight, offsetTop: 0, scale: 1, addEventListener: (t: string, l: () => void) => on(`vv:${t}`, l), removeEventListener: (t: string, l: () => void) => off(`vv:${t}`, l) }
  const host = { innerHeight, addEventListener: (t: string, l: () => void) => on(`w:${t}`, l), removeEventListener: (t: string, l: () => void) => off(`w:${t}`, l), scrollTo: (x: number, y: number) => { scrolls.push([x, y]) } }
  const fire = (type: string) => listeners.get(type)?.forEach(listener => listener())
  const count = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0)
  return { source: source as ViewportSource & { height: number; offsetTop: number; scale: number }, host: host as ViewportHost, fire, count, scrolls }
}

beforeEach(() => {
  // Run each scheduled frame at once, so a test reads the result of the event it fired.
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 0 })
})
afterEach(() => vi.unstubAllGlobals())

describe('trackViewport', () => {
  it('gives the root the visible height and marks an open keyboard', () => {
    const root = document.createElement('div')
    const { source, host, fire, scrolls } = fakes()
    const stop = trackViewport(root, host, source)
    expect(root.style.getPropertyValue('--app-height')).toBe('844px')
    expect(root.dataset.keyboard).toBeUndefined()

    // iOS: the keyboard covers the bottom 330 px and Safari pans the page by 120 to show the field.
    source.height = 514
    source.offsetTop = 120.4
    fire('vv:resize')
    expect(root.style.getPropertyValue('--app-height')).toBe('514px')
    expect(root.style.getPropertyValue('--vv-top')).toBe('120px')
    expect(root.dataset.keyboard).toBe('open')
    expect(scrolls.at(-1)).toEqual([0, 0])

    source.height = 844
    source.offsetTop = 0
    fire('vv:scroll')
    expect(root.dataset.keyboard).toBeUndefined()
    expect(root.style.getPropertyValue('--vv-top')).toBe('0px')
    stop()
  })

  it('leaves the page alone while someone pinch-zooms', () => {
    const root = document.createElement('div')
    const { source, host, fire } = fakes()
    const stop = trackViewport(root, host, source)
    source.scale = 2
    source.height = 422
    source.offsetTop = 300
    fire('vv:resize')
    expect(root.style.getPropertyValue('--app-height')).toBe('844px')
    expect(root.style.getPropertyValue('--vv-top')).toBe('0px')
    stop()
  })

  it('removes its listeners and properties when stopped', () => {
    const root = document.createElement('div')
    const { source, host, count } = fakes()
    const stop = trackViewport(root, host, source)
    expect(count()).toBe(4)
    stop()
    expect(count()).toBe(0)
    expect(root.style.getPropertyValue('--app-height')).toBe('')
    expect(root.dataset.keyboard).toBeUndefined()
  })

  it('does nothing without a visual viewport', () => {
    const root = document.createElement('div')
    const { host } = fakes()
    trackViewport(root, host, null)()
    expect(root.getAttribute('style')).toBeNull()
  })
})
