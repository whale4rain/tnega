// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { createElement, useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { swipeCloses, useSwipeClose } from './swipe'

afterEach(cleanup)

describe('swipeCloses', () => {
  it('closes past a third, or on a flick, and never backwards', () => {
    expect(swipeCloses(300, 800, 0.1)).toBe(true)
    expect(swipeCloses(100, 800, 0.1)).toBe(false)
    expect(swipeCloses(60, 800, 0.9)).toBe(true)
    expect(swipeCloses(0, 800, 2)).toBe(false)
  })
})

function Sheet({ onClose, direction }: { onClose: () => void; direction: 'down' | 'left' }) {
  const ref = useRef<HTMLDivElement>(null)
  useSwipeClose(ref, { direction, zone: 60, enabled: true, onClose })
  return createElement('div', { ref, 'data-testid': 'sheet' })
}

function touch(target: Element, type: string, x: number, y: number, timeStamp: number) {
  const point = { identifier: 1, clientX: x, clientY: y, target }
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    touches: { value: type === 'touchend' ? [] : [point] },
    changedTouches: { value: [point] },
    timeStamp: { value: timeStamp },
  })
  act(() => { target.dispatchEvent(event) })
  return event
}

describe('useSwipeClose', () => {
  it('follows a drag down from the top and closes on release past a third', () => {
    const onClose = vi.fn()
    const { getByTestId } = render(createElement(Sheet, { onClose, direction: 'down' }))
    const sheet = getByTestId('sheet')
    Object.defineProperty(sheet, 'offsetHeight', { value: 600 })
    touch(sheet, 'touchstart', 100, 10, 0)
    const move = touch(sheet, 'touchmove', 102, 260, 800)
    expect(move.defaultPrevented).toBe(true)
    expect(sheet.style.transform).toBe('translateY(250px)')
    touch(sheet, 'touchend', 102, 260, 900)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(sheet.style.transform).toBe('')
  })

  it('leaves a sideways drag (the tab strip) and a short slow drag alone', () => {
    const onClose = vi.fn()
    const { getByTestId } = render(createElement(Sheet, { onClose, direction: 'down' }))
    const sheet = getByTestId('sheet')
    Object.defineProperty(sheet, 'offsetHeight', { value: 600 })
    touch(sheet, 'touchstart', 100, 10, 0)
    const sideways = touch(sheet, 'touchmove', 180, 20, 100)
    expect(sideways.defaultPrevented).toBe(false)
    touch(sheet, 'touchend', 180, 20, 200)
    touch(sheet, 'touchstart', 100, 10, 1000)
    touch(sheet, 'touchmove', 100, 60, 1500)
    touch(sheet, 'touchend', 100, 60, 1600)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('swipes a left sheet closed to the left', () => {
    const onClose = vi.fn()
    const { getByTestId } = render(createElement(Sheet, { onClose, direction: 'left' }))
    const sheet = getByTestId('sheet')
    Object.defineProperty(sheet, 'offsetWidth', { value: 300 })
    touch(sheet, 'touchstart', 250, 400, 0)
    touch(sheet, 'touchmove', 200, 402, 40)
    touch(sheet, 'touchend', 150, 402, 80)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
