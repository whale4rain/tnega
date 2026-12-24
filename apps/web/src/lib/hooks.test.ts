// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react'
import { createElement, Suspense } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lazyWithPrefetch, scheduleIdle } from './hooks'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('lazyWithPrefetch', () => {
  it('renders synchronously without hitting Suspense fallback once prefetched', async () => {
    const Sample = ({ label }: { label: string }) => createElement('div', { 'data-testid': 'sample' }, label)
    const loader = lazyWithPrefetch(async () => Sample)
    await loader.prefetch()

    const view = render(
      createElement(
        Suspense,
        { fallback: createElement('div', { 'data-testid': 'fallback' }, 'Loading…') },
        createElement(loader.Component, { label: 'Ready' }),
      ),
    )

    expect(view.queryByTestId('fallback')).toBeNull()
    expect(view.getByTestId('sample').textContent).toBe('Ready')
  })

  it('retries cleanly after a failed prefetch', async () => {
    const Sample = () => createElement('div', null, 'Recovered')
    let attempts = 0
    const loader = lazyWithPrefetch(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('network blip')
      return Sample
    })

    await expect(loader.prefetch()).rejects.toThrow('network blip')
    await loader.prefetch()
    expect(attempts).toBe(2)

    const view = render(
      createElement(Suspense, { fallback: null }, createElement(loader.Component, {})),
    )
    await waitFor(() => expect(view.getByText('Recovered')).toBeTruthy())
  })
})

describe('scheduleIdle', () => {
  it('uses setTimeout fallback when requestIdleCallback is unavailable and cancels cleanly', () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const cancel = scheduleIdle(fn, 500, 120)
    vi.advanceTimersByTime(100)
    expect(fn).not.toHaveBeenCalled()
    cancel()
    vi.advanceTimersByTime(200)
    expect(fn).not.toHaveBeenCalled()

    scheduleIdle(fn, 500, 120)
    vi.advanceTimersByTime(120)
    expect(fn).toHaveBeenCalledOnce()
  })
})
