import { contextBridge, ipcRenderer } from 'electron'

/** Servers the window can show instead of this computer, and which one it shows (Settings → Connection). */
const connections = Object.freeze({
  state: (): Promise<unknown> => ipcRenderer.invoke('tnega:connections'),
  add: (label: string, url: string): Promise<unknown> => ipcRenderer.invoke('tnega:connection-add', label, url),
  remove: (id: string): Promise<unknown> => ipcRenderer.invoke('tnega:connection-remove', id),
  /** `local` is this computer. The window loads the chosen one. */
  use: (id: string): Promise<unknown> => ipcRenderer.invoke('tnega:connection-use', id),
})

const updates = Object.freeze({
  state: (): Promise<unknown> => ipcRenderer.invoke('tnega:update-state'),
  check: (): Promise<unknown> => ipcRenderer.invoke('tnega:update-check'),
  setChannel: (channel: 'stable' | 'preview'): Promise<unknown> => ipcRenderer.invoke('tnega:update-channel', channel),
  install: (): Promise<void> => ipcRenderer.invoke('tnega:update-install') as Promise<void>,
  onState: (listener: (state: unknown) => void): (() => void) => {
    const handler = (_event: unknown, state: unknown) => listener(state)
    ipcRenderer.on('tnega:update-state', handler)
    return () => { ipcRenderer.removeListener('tnega:update-state', handler) }
  },
})

const desktopApi = Object.freeze({
  /** This computer's own page. */
  connection: 'local',
  connections,
  notifyCompletion: (outcome: 'completed' | 'failed' | 'waiting'): Promise<boolean> => ipcRenderer.invoke('tnega:completion', outcome),
  pickFolder: (): Promise<string | undefined> => ipcRenderer.invoke('tnega:pick-folder') as Promise<string | undefined>,
  revealWorkspace: (path: string): Promise<void> => ipcRenderer.invoke('tnega:reveal-workspace', path) as Promise<void>,
  /** Hand a workspace file to the system: its default app, or the file manager. */
  files: Object.freeze({
    open: (workspace: string, path: string): Promise<string> => ipcRenderer.invoke('tnega:open-file', workspace, path) as Promise<string>,
    reveal: (workspace: string, path: string): Promise<string> => ipcRenderer.invoke('tnega:reveal-file', workspace, path) as Promise<string>,
  }),
  version: (): string => ipcRenderer.sendSync('tnega:version') as string,
  /** Where the native window controls sit: top-left on macOS, top-right elsewhere. */
  platform: process.platform,
  updates,
  setTitleBarColors: (colors: { background: string, foreground: string }): void => ipcRenderer.send('tnega:title-bar-colors', colors),
  browser: Object.freeze({
    setBounds: (rect: { x: number, y: number, width: number, height: number } | null): void => ipcRenderer.send('tnega:browser-bounds', rect),
    navigate: (url: string): void => ipcRenderer.send('tnega:browser-navigate', url),
    command: (command: 'back' | 'forward' | 'reload' | 'stop' | 'state'): void => ipcRenderer.send('tnega:browser-command', command),
    onState: (listener: (state: unknown) => void): (() => void) => {
      const handler = (_event: unknown, state: unknown) => listener(state)
      ipcRenderer.on('tnega:browser-state', handler)
      return () => { ipcRenderer.removeListener('tnega:browser-state', handler) }
    },
    onReveal: (listener: () => void): (() => void) => {
      const handler = () => listener()
      ipcRenderer.on('tnega:browser-reveal', handler)
      return () => { ipcRenderer.removeListener('tnega:browser-reveal', handler) }
    },
  }),
})

/**
 * A tnega server's page, shown in this window. It runs on another machine, so
 * it gets nothing that reaches this one: no folder dialog, no files, no
 * browser view. The page then works as it does in any browser, plus the
 * window chrome and Connection, so the person can switch back.
 */
const serverApi = Object.freeze({
  connection: 'server',
  connections,
  notifyCompletion: desktopApi.notifyCompletion,
  version: desktopApi.version,
  platform: process.platform,
  updates,
  setTitleBarColors: desktopApi.setTitleBarColors,
})

const trust: unknown = ipcRenderer.sendSync('tnega:page-trust')
if (trust === 'local') contextBridge.exposeInMainWorld('tnegaDesktop', desktopApi)
else if (trust === 'server') contextBridge.exposeInMainWorld('tnegaDesktop', serverApi)
