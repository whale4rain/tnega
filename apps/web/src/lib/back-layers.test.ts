// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dropStaleGuard, noteAppUrl, openLayer, resetLayers } from './back-layers'

/** jsdom fires popstate for history.back() on a later task. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

/** A layer that closes when asked, like a sheet whose close unmounts it. */
function sheet() {
  const closed = vi.fn()
  let remove = () => {}
  remove = openLayer(() => { closed(); remove() })
  return { closed, remove: () => remove() }
}

beforeEach(() => {
  resetLayers()
  history.replaceState(null, '', '/#session-a')
})
afterEach(() => resetLayers())

describe('Back closes the top layer', () => {
  it('closes the top layer on Back, and only that one', async () => {
    const start = history.length
    const sidebar = sheet()
    const menu = sheet()
    expect(history.length).toBe(start + 1)

    history.back()
    await settle()
    expect(menu.closed).toHaveBeenCalledTimes(1)
    expect(sidebar.closed).not.toHaveBeenCalled()

    history.back()
    await settle()
    await settle()
    expect(sidebar.closed).toHaveBeenCalledTimes(1)
    expect(location.hash).toBe('#session-a')
    expect(history.state).toBeNull()
  })

  it('keeps the guard when the layer asks before closing, so the next Back still stays', async () => {
    const asked = vi.fn()
    // Settings with unsaved changes: Back asks, and the person keeps it open.
    openLayer(asked)
    history.back()
    await settle()
    expect(asked).toHaveBeenCalledTimes(1)
    expect(history.state).toMatchObject({ tnegaBack: true })
    history.back()
    await settle()
    expect(asked).toHaveBeenCalledTimes(2)
  })

  it('keeps the hash the app moved to while a sheet was open, on Back too', async () => {
    const workbench = sheet()
    // A thread opened from the Board: the app replaces the hash in place.
    history.replaceState(history.state, '', '/#p/x/thread')
    noteAppUrl(location.href)
    history.back()
    await settle()
    await settle()
    expect(workbench.closed).toHaveBeenCalledTimes(1)
    expect(location.hash).toBe('#p/x/thread')
  })

  it('takes its entry back off when closed another way, keeping the hash the app moved to', async () => {
    const close = vi.fn()
    const remove = openLayer(close)
    history.replaceState(history.state, '', '/#session-b')
    noteAppUrl(location.href)
    const hashes: string[] = []
    const onHash = () => hashes.push(location.hash)
    window.addEventListener('hashchange', onHash)
    remove()
    await settle()
    window.removeEventListener('hashchange', onHash)
    expect(close).not.toHaveBeenCalled()
    expect(location.hash).toBe('#session-b')
    expect(hashes.every(hash => hash === '#session-b')).toBe(true)
    expect(history.state).toBeNull()
  })

  it('keeps a guard for a layer opened while another one closes, and steps back only once', async () => {
    const menu = openLayer(vi.fn())
    const dialog = vi.fn()
    // A menu item that opens a confirm: the menu closes and the dialog opens in the same tick,
    // and development mode unmounts and mounts the dialog's effect once more.
    menu()
    openLayer(vi.fn())()
    openLayer(dialog)
    await settle()
    expect(history.state).toMatchObject({ tnegaBack: true })
    history.back()
    await settle()
    expect(dialog).toHaveBeenCalledTimes(1)
    expect(location.hash).toBe('#session-a')
  })

  it('steps off a guard left by a reload, keeping the URL', async () => {
    history.pushState({ tnegaBack: true }, '', '/#session-c')
    dropStaleGuard()
    await settle()
    expect(history.state).toBeNull()
    expect(location.hash).toBe('#session-c')
  })
})
