// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Choice, Menu, SectionChoice } from './Menu'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const items = [
  { key: 'fork', label: 'Fork', onSelect: vi.fn() },
  { key: 'copy', label: 'Copy link', onSelect: vi.fn() },
  { key: 'compact', label: 'Compact context', onSelect: vi.fn() },
]

/** jsdom has no matchMedia; a phone answers yes to every max-width query. */
function phone(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
}

it('jumps to the next item by its first letter and closes on Tab, back on its trigger', () => {
  const view = render(createElement(Menu, { label: 'Session actions', trigger: '…', items }))
  const trigger = view.getByRole('button', { name: 'Session actions' })
  fireEvent.click(trigger)
  const menu = view.getByRole('menu', { name: 'Session actions' })
  expect(document.activeElement?.textContent).toBe('Fork')
  fireEvent.keyDown(menu, { key: 'c' })
  expect(document.activeElement?.textContent).toBe('Copy link')
  fireEvent.keyDown(menu, { key: 'c' })
  expect(document.activeElement?.textContent).toBe('Compact context')
  fireEvent.keyDown(menu, { key: 'c' })
  expect(document.activeElement?.textContent).toBe('Copy link')
  fireEvent.keyDown(menu, { key: 'Tab' })
  expect(view.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('returns focus to a choice after Escape', () => {
  const view = render(createElement(Choice, { label: 'Mode', value: 'auto', onChange: vi.fn(), options: [{ value: 'auto', label: 'Auto' }, { value: 'plan', label: 'Plan' }] }))
  const trigger = view.getByRole('button', { name: 'Mode: Auto' })
  fireEvent.click(trigger)
  expect(view.getByRole('listbox', { name: 'Mode' })).toBeTruthy()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(view.queryByRole('listbox')).toBeNull()
  expect(document.activeElement).toBe(trigger)
})

it('shows a choice by its short name and announces the full one', () => {
  const view = render(createElement(Choice, { label: 'Reasoning effort', value: 'default', onChange: vi.fn(), options: [{ value: 'default', label: 'Default effort', short: 'Effort' }] }))
  const trigger = view.getByRole('button', { name: 'Reasoning effort: Default effort' })
  expect(trigger.textContent).toBe('Effort')
})

it('opens as a sheet over a scrim on a phone, and a tap on the scrim closes it', () => {
  phone(true)
  const view = render(createElement(Menu, { label: 'Session actions', trigger: '…', items }))
  fireEvent.click(view.getByRole('button', { name: 'Session actions' }))
  const menu = view.getByRole('menu', { name: 'Session actions' })
  expect(menu.classList.contains('is-sheet')).toBe(true)
  // Portalled out of the trigger's tree, yet picking an item still works.
  expect(view.container.contains(menu)).toBe(false)
  fireEvent.pointerDown(menu.querySelector('button')!)
  fireEvent.click(view.getByRole('menuitem', { name: 'Copy link' }))
  expect(items[1]!.onSelect).toHaveBeenCalledOnce()
  fireEvent.click(view.getByRole('button', { name: 'Session actions' }))
  const scrim = document.querySelector('.menu-sheet-scrim')
  if (!scrim) throw new Error('no scrim')
  // The press keeps the scrim under the finger, so the tap's click lands on it and not on what is beneath.
  fireEvent.pointerDown(scrim)
  expect(document.querySelector('.menu-sheet-scrim')).toBe(scrim)
  fireEvent.click(scrim)
  expect(view.queryByRole('menu')).toBeNull()
})

it('flips a popover to the side that has room and keeps it inside the window', () => {
  phone(false)
  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) })
  const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    // The trigger sits near the top-right corner; the popover is 300 tall and 260 wide.
    if (this.classList.contains('menu-popover')) return rect(window.innerWidth - 120, 0, 260, 300)
    return rect(window.innerWidth - 60, 20, 40, 30)
  })
  const view = render(createElement(Menu, { label: 'More', trigger: '…', side: 'top', items }))
  act(() => { fireEvent.click(view.getByRole('button', { name: 'More' })) })
  const menu = view.getByRole('menu', { name: 'More' })
  expect(menu.classList.contains('side-bottom')).toBe(true)
  // It would overhang the right edge by 148 (1024 − 8 − 1164), so it slides left by that much.
  expect(window.innerWidth).toBe(1024)
  expect(menu.style.translate).toBe('-148px 0')
  spy.mockRestore()
})

it('does not nest radiogroup inside listbox when SectionChoice contains segments', () => {
  const view = render(createElement(SectionChoice, {
    label: 'Model',
    summary: 'One · High',
    sections: [
      { key: 'models', label: '', items: [{ key: 'm1', label: 'One', selected: true, select: vi.fn() }] },
      { key: 'thinking', label: 'Thinking', layout: 'segments', items: [{ key: 'high', label: 'High', selected: true, select: vi.fn() }] },
    ],
  }))
  fireEvent.click(view.getByRole('button', { name: 'Model: One · High' }))
  const radiogroup = view.getByRole('radiogroup', { name: 'Thinking' })
  expect(radiogroup.closest('[role="listbox"]')).toBeNull()
  const option = view.getByRole('option', { name: 'One' })
  expect(option.closest('[role="listbox"]')).toBeTruthy()
})
