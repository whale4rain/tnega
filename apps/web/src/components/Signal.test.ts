// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { createElement, Fragment } from 'react'
import { afterEach, expect, it } from 'vitest'
import { Bead, Signal } from './Signal'

afterEach(cleanup)

it('draws needs you and working as water beads, never a flat dot', () => {
  const view = render(createElement(Fragment, null, createElement(Signal, { signal: 'you' }), createElement(Signal, { signal: 'working' })))
  const beads = view.container.querySelectorAll('svg.bead')
  expect(beads).toHaveLength(2)
  for (const bead of beads) {
    expect(bead.getAttribute('aria-hidden')).toBe('true')
    expect(bead.querySelector('radialGradient')).toBeTruthy()
    expect(bead.querySelector('.bead-catch')).toBeTruthy()
    expect(bead.querySelectorAll('.bead-drop').length).toBeGreaterThanOrEqual(3)
  }
  expect(view.container.querySelector('.signal-you svg.bead')).toBeTruthy()
  expect(view.container.querySelector('.signal-working svg.bead')).toBeTruthy()
  expect(view.getByText('Needs you')).toBeTruthy()
})

it('gives each bead its own gradient and its own phase in the working loop', () => {
  const view = render(createElement(Fragment, null, createElement(Signal, { signal: 'working' }), createElement(Signal, { signal: 'working' })))
  const fills = [...view.container.querySelectorAll('radialGradient')].map(node => node.id)
  expect(new Set(fills).size).toBe(2)
  for (const body of view.container.querySelectorAll<SVGGElement>('.bead-body')) {
    expect(body.style.animationDelay).toMatch(/^-?\d+(\.\d)?s$/)
  }
})

it('shows the time, not a bead, when idle', () => {
  const view = render(createElement(Signal, { signal: 'idle', at: Date.now() }))
  expect(view.container.querySelector('svg.bead')).toBeNull()
  expect(view.container.querySelector('.signal-time')?.textContent).toBe('now')
})

it('memoizes Bead and keeps count visible from 1 upward', () => {
  expect((Bead as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'))
  const view = render(createElement(Signal, { signal: 'working', count: 1 }))
  expect(view.container.querySelector('.signal-count')?.textContent).toBe('1')
})
