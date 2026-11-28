// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement, Fragment } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TOOLTIP_DELAY_MS, TooltipHost } from './TooltipHost'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function mount() {
  return render(createElement(Fragment, null,
    createElement(TooltipHost),
    createElement('button', { type: 'button', title: 'Show sidebar (Ctrl+B)' }, createElement('svg')),
    createElement('button', { type: 'button', title: 'Agent', 'aria-label': 'Agent: Coding' }, 'Coding'),
    createElement('p', { title: '/a/very/long/path' }, 'path'),
  ))
}

it('shows the title as an ink tooltip after a rest, without the browser tooltip, and puts it back', () => {
  const view = mount()
  const toggle = view.getByRole('button', { name: 'Show sidebar (Ctrl+B)' })
  fireEvent.pointerOver(toggle, { pointerType: 'mouse' })
  // The native tooltip is held back at once; the control keeps its name meanwhile.
  expect(toggle.hasAttribute('title')).toBe(false)
  expect(view.getByRole('button', { name: 'Show sidebar (Ctrl+B)' })).toBe(toggle)
  expect(view.queryByRole('tooltip')).toBeNull()
  act(() => { vi.advanceTimersByTime(TOOLTIP_DELAY_MS) })
  expect(view.getByRole('tooltip').textContent).toBe('Show sidebar (Ctrl+B)')
  fireEvent.pointerOut(toggle, { pointerType: 'mouse', relatedTarget: document.body })
  expect(view.queryByRole('tooltip')).toBeNull()
  expect(toggle.getAttribute('title')).toBe('Show sidebar (Ctrl+B)')
  expect(toggle.hasAttribute('aria-label')).toBe(false)
})

it('shows at once on keyboard focus and hides on a press', () => {
  const view = mount()
  const agent = view.getByRole('button', { name: 'Agent: Coding' })
  fireEvent.keyDown(document, { key: 'Tab' })
  act(() => { agent.focus() })
  act(() => { vi.advanceTimersByTime(0) })
  expect(view.getByRole('tooltip').textContent).toBe('Agent')
  fireEvent.pointerDown(agent)
  expect(view.queryByRole('tooltip')).toBeNull()
  expect(agent.getAttribute('title')).toBe('Agent')
})

it('leaves touch and plain text alone', () => {
  const view = mount()
  fireEvent.pointerOver(view.getByRole('button', { name: 'Show sidebar (Ctrl+B)' }), { pointerType: 'touch' })
  fireEvent.pointerOver(view.getByText('path'), { pointerType: 'mouse' })
  act(() => { vi.advanceTimersByTime(TOOLTIP_DELAY_MS * 2) })
  expect(view.queryByRole('tooltip')).toBeNull()
  expect(view.getByText('path').getAttribute('title')).toBe('/a/very/long/path')
})
