// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openLayer, resetLayers } from './back-layers'

/** jsdom fires popstate for history.back() on a later task. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

beforeEach(() => {
  resetLayers()
  history.replaceState(null, '', '/#session-a')
})
afterEach(() => resetLayers())

describe('Back closes the top layer', () => {
  it('closes the top layer on Back, and only that one', async () => {
    const sidebar = vi.fn()
    const menu = vi.fn()
    const start = history.length
    openLayer(sidebar)
    openLayer(menu)
    expect(history.length).toBe(start + 1)

    history.back()
    await settle()
    expect(menu).toHaveBeenCalledTimes(1)
    expect(sidebar).not.toHaveBeenCalled()

    history.back()
    await settle()
    expect(sidebar).toHaveBeenCalledTimes(1)
    expect(location.hash).toBe('#session-a')
  })

  it('takes its entry back off when closed another way, keeping the hash the app moved to', async () => {
    const close = vi.fn()
    const remove = openLayer(close)
    // The person picks another session in the sidebar: the app replaces the hash in place.
    history.replaceState(history.state, '', '/#session-b')
    const hashes: string[] = []
    const onHash = () => hashes.push(location.hash)
    window.addEventListener('hashchange', onHash)
    remove()
    await settle()
    window.removeEventListener('hashchange', onHash)
    expect(close).not.toHaveBeenCalled()
    expect(location.hash).toBe('#session-b')
    expect(hashes.every(hash => hash === '#session-b')).toBe(true)
    // No guard is left: another Back would leave the app instead of closing nothing.
    expect(history.state).toBeNull()
  })

  it('keeps a guard for a layer opened while another one closes', async () => {
    const menu = openLayer(vi.fn())
    const dialog = vi.fn()
    // A menu item that opens a confirm: the menu closes and the dialog opens in the same tick.
    menu()
    openLayer(dialog)
    await settle()
    expect(history.state).toMatchObject({ tnegaBack: true })
    history.back()
    await settle()
    expect(dialog).toHaveBeenCalledTimes(1)
  })
})
