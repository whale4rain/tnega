// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { ImageViewer } from './ImageStrip'

afterEach(cleanup)

it('portals ImageViewer to body, locks scroll, restores focus, and stops Escape propagation', () => {
  const opener = document.createElement('button')
  document.body.appendChild(opener)
  opener.focus()
  const onClose = vi.fn()
  const onWindowKey = vi.fn()
  window.addEventListener('keydown', onWindowKey)
  try {
    const view = render(createElement(ImageViewer, { src: 'data:image/png;base64,AA==', name: 'Shot', onClose }))
    const dialog = view.getByRole('dialog', { name: 'Shot' })
    expect(view.container.contains(dialog)).toBe(false)
    expect(dialog.parentElement).toBe(document.body)
    expect(document.body.style.overflow).toBe('hidden')
    expect(document.activeElement).toBe(view.getByRole('button', { name: 'Close' }))

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    expect(onWindowKey).not.toHaveBeenCalled()

    view.unmount()
    expect(document.body.style.overflow).toBe('')
    expect(document.activeElement).toBe(opener)
  } finally {
    window.removeEventListener('keydown', onWindowKey)
    opener.remove()
  }
})
