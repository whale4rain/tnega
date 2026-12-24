// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dialog } from './Dialog'

afterEach(cleanup)

it('keeps Tab inside the dialog and locks the page behind it', () => {
  const view = render(createElement(Dialog, { title: 'Rename', onClose: vi.fn(), footer: createElement('button', { type: 'button' }, 'Save'),
    children: createElement('input', { 'aria-label': 'Name' }) }))
  const name = view.getByRole('textbox', { name: 'Name' })
  const save = view.getByRole('button', { name: 'Save' })
  const close = view.getByRole('button', { name: 'Close' })
  expect(document.activeElement).toBe(name)
  expect(document.body.style.overflow).toBe('hidden')
  save.focus()
  fireEvent.keyDown(document, { key: 'Tab' })
  expect(document.activeElement).toBe(close)
  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(save)
  view.unmount()
  expect(document.body.style.overflow).toBe('')
})

it('closes only the top dialog on Escape', () => {
  const outer = vi.fn()
  function Stack() {
    const [inner, setInner] = useState(true)
    return createElement(Dialog, { title: 'Settings', onClose: outer,
      children: inner ? createElement(Dialog, { title: 'Add model', onClose: () => setInner(false), children: createElement('input', { 'aria-label': 'Id' }) }) : 'done' })
  }
  const view = render(createElement(Stack))
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(view.queryByRole('dialog', { name: 'Add model' })).toBeNull()
  expect(outer).not.toHaveBeenCalled()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(outer).toHaveBeenCalledOnce()
})

it('stops Escape propagation so underlying window listeners do not also dismiss', () => {
  const onClose = vi.fn()
  const onWindowKey = vi.fn()
  window.addEventListener('keydown', onWindowKey)
  try {
    render(createElement(Dialog, { title: 'Confirm', onClose, children: createElement('button', { type: 'button' }, 'OK') }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    expect(onWindowKey).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('keydown', onWindowKey)
  }
})
