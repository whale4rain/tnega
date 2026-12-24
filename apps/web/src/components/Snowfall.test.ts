// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Snowfall } from './Snowfall'

function motion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduce && query.includes('reduce'), media: query,
    addEventListener: () => {}, removeEventListener: () => {},
  }))
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete document.documentElement.dataset.snow
})

it('falls when Snow is set to Always and stops when it is turned off', async () => {
  motion(false)
  document.documentElement.dataset.snow = 'on'
  const view = render(createElement('div', { className: 'work-surface' }, createElement(Snowfall)))
  expect(view.container.querySelector('canvas.snowfall')).not.toBeNull()
  await act(async () => {
    document.documentElement.dataset.snow = 'off'
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(view.container.querySelector('canvas.snowfall')).toBeNull()
})

it('never falls when the system asks for reduced motion', () => {
  motion(true)
  document.documentElement.dataset.snow = 'on'
  const view = render(createElement('div', null, createElement(Snowfall)))
  expect(view.container.querySelector('canvas.snowfall')).toBeNull()
})

it('caches ledge layout and theme tokens across idle frames without shadowBlur', async () => {
  motion(false)
  document.documentElement.dataset.snow = 'on'
  document.documentElement.dataset.theme = 'light'

  const frames: FrameRequestCallback[] = []
  let nextFrame = 1
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb)
    return nextFrame++
  })
  vi.stubGlobal('cancelAnimationFrame', () => {})

  const ctx = {
    shadowBlur: 0,
    shadowOffsetY: 0,
    shadowColor: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    arc: vi.fn(),
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)

  const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation(() => ({
    borderTopLeftRadius: '12px',
    getPropertyValue: (name: string) => {
      if (name === '--snow') return '#eaecef'
      if (name === '--snow-flake') return 'rgba(100,100,100,0.4)'
      if (name === '--snow-shade') return 'rgba(0,0,0,0.12)'
      return ''
    },
  }) as unknown as CSSStyleDeclaration)

  let roCb: ResizeObserverCallback | undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: ResizeObserverCallback) { roCb = cb }
    observe() {}
    unobserve() {}
    disconnect() {}
  })

  const view = render(
    createElement('div', { className: 'work-surface' },
      createElement('div', { className: 'user-bubble' }, 'Hello'),
      createElement(Snowfall)),
  )
  const host = view.container.firstElementChild as HTMLElement
  Object.defineProperty(host, 'clientWidth', { configurable: true, value: 800 })
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 600 })
  const bubble = view.container.querySelector('.user-bubble') as HTMLElement
  const rectSpy = vi.spyOn(bubble, 'getBoundingClientRect').mockReturnValue({
    top: 200, bottom: 240, left: 100, right: 300, width: 200, height: 40, x: 100, y: 200, toJSON: () => ({}),
  })
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
    top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}),
  })

  roCb?.([{ target: host } as unknown as ResizeObserverEntry], {} as ResizeObserver)
  styleSpy.mockClear()
  rectSpy.mockClear()

  // First frame populates caches.
  frames.shift()?.(16)
  expect(styleSpy).toHaveBeenCalled()
  expect(rectSpy).toHaveBeenCalledTimes(1)

  styleSpy.mockClear()
  rectSpy.mockClear()

  // Subsequent idle frames perform zero layout or style reads and never use shadowBlur.
  for (let i = 2; i <= 10; i++) frames.shift()?.(i * 16)
  expect(styleSpy).not.toHaveBeenCalled()
  expect(rectSpy).not.toHaveBeenCalled()
  expect(ctx.shadowBlur).toBe(0)

  // Changing data-theme triggers one style re-read on the next frame.
  await act(async () => {
    document.documentElement.dataset.theme = 'dark'
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  frames.shift()?.(200)
  expect(styleSpy).toHaveBeenCalledTimes(1)
  delete document.documentElement.dataset.theme
})
