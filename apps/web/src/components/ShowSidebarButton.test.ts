// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ShowSidebarButton } from './ShowSidebarButton'

afterEach(cleanup)

it('shows the sidebar with the same panel icon the sidebar hides with, not a word', () => {
  const onToggle = vi.fn()
  render(createElement(ShowSidebarButton, { sidebarOpen: false, onToggle }))
  const button = screen.getByRole('button', { name: 'Show sidebar' })
  expect(button.textContent).toBe('')
  expect(button.querySelector('svg.lucide-panel-left')).not.toBeNull()
  fireEvent.click(button)
  expect(onToggle).toHaveBeenCalledOnce()
})

it('steps out of the tab order while the sidebar is open', () => {
  render(createElement(ShowSidebarButton, { sidebarOpen: true }))
  expect(screen.queryByRole('button', { name: 'Show sidebar' })).toBeNull()
  const button = screen.getByRole('button', { hidden: true })
  expect(button.tabIndex).toBe(-1)
})
