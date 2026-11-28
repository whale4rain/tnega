import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

const preloadPath = resolve(import.meta.dirname, '../src/preload.ts')

async function readPreload(): Promise<string> {
  try {
    return await readFile(preloadPath, 'utf8')
  } catch {
    return ''
  }
}

describe('desktop preload bridge', () => {
  test('exposes only workspace and application integration methods', async () => {
    const preload = await readPreload()

    expect(preload).toContain("contextBridge.exposeInMainWorld('tnegaDesktop'")
    expect(preload).toContain('pickFolder')
    expect(preload).toContain('revealWorkspace')
    expect(preload).toContain('version')
    expect(preload).toContain("ipcRenderer.send('tnega:title-bar-colors'")
    expect(preload).not.toContain('nodeIntegration')
  })
})

describe('desktop file bridge', () => {
  test('hands a workspace file to the system by workspace and relative path', async () => {
    const preload = await readPreload()

    expect(preload).toContain("ipcRenderer.invoke('tnega:open-file', workspace, path)")
    expect(preload).toContain("ipcRenderer.invoke('tnega:reveal-file', workspace, path)")
  })
})

describe('desktop browser bridge', () => {
  test('only places, navigates and observes the agent browser view', async () => {
    const preload = await readPreload()

    for (const channel of ['tnega:browser-bounds', 'tnega:browser-navigate', 'tnega:browser-command']) {
      expect(preload).toContain(`ipcRenderer.send('${channel}'`)
    }
    expect(preload).toContain("ipcRenderer.on('tnega:browser-state'")
    expect(preload).toContain("ipcRenderer.on('tnega:browser-reveal'")
    // Listeners are removable, and the renderer never sees the raw IPC event.
    expect(preload).toContain("ipcRenderer.removeListener('tnega:browser-state'")
    expect(preload).toMatch(/\(_event: unknown, state: unknown\) => listener\(state\)/)
  })
})

describe('desktop bridge for a server page', () => {
  test('a server page gets connections and window chrome, never folders, files or the browser view', async () => {
    const preload = await readPreload()
    expect(preload).toContain("ipcRenderer.sendSync('tnega:page-trust')")
    const server = preload.slice(preload.indexOf('const serverApi'), preload.indexOf('const trust'))
    expect(server).toContain('connections')
    expect(server).toContain('setTitleBarColors')
    for (const forbidden of ['pickFolder', 'revealWorkspace', 'files', 'browser']) expect(server).not.toContain(forbidden)
    expect(preload).toContain("if (trust === 'local') contextBridge.exposeInMainWorld('tnegaDesktop', desktopApi)")
    expect(preload).toContain("else if (trust === 'server') contextBridge.exposeInMainWorld('tnegaDesktop', serverApi)")
  })
})
