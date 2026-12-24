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
