// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it } from 'vitest'
import { WelcomeHero } from './Welcome'

afterEach(cleanup)

it('greets you by the time of day in one short line, with no mark and no question', () => {
  const view = render(createElement(WelcomeHero, { agentType: 'general', now: new Date(2026, 10, 12, 15) }))
  expect(view.getByRole('heading').textContent).toBe('Good afternoon')
  expect(view.container.querySelector('svg')).toBeNull()
})
