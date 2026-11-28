export interface TnegaDesktopApi {
  /**
   * Which page has this bridge: this computer's own (`local`, everything below)
   * or a tnega server the window shows (`server`: no folder dialog, files or
   * browser view, which would reach this computer for a page from another).
   */
  connection: 'local' | 'server'
  /** Servers the window can show instead of this computer (Settings → Connection). */
  connections: TnegaDesktopConnectionsApi
  pickFolder?(): Promise<string | undefined>
  revealWorkspace?(path: string): Promise<void>
  version(): string
  /** Open a workspace file with the system's app for it, or show it in the file manager. */
  files?: TnegaDesktopFilesApi
  /** `process.platform` of the host; the renderer keeps clear of the native window controls with it. */
  platform?: string
  /** Recolour the native window controls to match what the renderer draws behind them. */
  setTitleBarColors?(colors: { background: string, foreground: string }): void
  /** The agent's in-app browser, positioned over the renderer's Browser panel. */
  browser?: TnegaDesktopBrowserApi
  /** Self-update from GitHub releases (installed builds only). */
  updates?: TnegaDesktopUpdatesApi
}

export interface TnegaDesktopServer {
  id: string
  label: string
  /** The server's origin. */
  url: string
}

export interface TnegaDesktopConnectionState {
  /** `local` is this computer. */
  active: string
  servers: TnegaDesktopServer[]
  /** Why the chosen server could not be shown, when it could not. */
  error?: string
}

export interface TnegaDesktopConnectionsApi {
  state(): Promise<TnegaDesktopConnectionState | undefined>
  /** Checks that the address answers as a tnega server before saving it. */
  add(label: string, url: string): Promise<{ state: TnegaDesktopConnectionState; id: string } | { error: string } | undefined>
  remove(id: string): Promise<TnegaDesktopConnectionState | undefined>
  /** Show this server (or `local`) in the window; this computer's own host keeps running. */
  use(id: string): Promise<{ state: TnegaDesktopConnectionState } | { error: string } | undefined>
}

export type TnegaDesktopUpdateState = { channel: 'stable' | 'preview' } & (
  | { status: 'unsupported'; version: string }
  | { status: 'idle'; version: string; checkedAt?: number }
  | { status: 'checking'; version: string }
  | { status: 'downloading'; version: string; next: string; percent: number }
  | { status: 'available'; version: string; next: string }
  | { status: 'ready'; version: string; next: string }
  | { status: 'installing'; version: string; next: string }
  | { status: 'error'; version: string; message: string; checkedAt?: number }
)

export interface TnegaDesktopUpdatesApi {
  state(): Promise<TnegaDesktopUpdateState | undefined>
  check(): Promise<TnegaDesktopUpdateState | undefined>
  setChannel(channel: 'stable' | 'preview'): Promise<TnegaDesktopUpdateState | undefined>
  /** Shut the runtime down, install the downloaded version and relaunch; for an `available` update, open its download page. */
  install(): Promise<void>
  onState(listener: (state: TnegaDesktopUpdateState) => void): () => void
}

export type TnegaDesktopOpenResult = 'opened' | 'revealed' | 'missing' | 'failed'

export interface TnegaDesktopFilesApi {
  /** Programs (`.exe`, `.app`, …) are shown in the file manager instead of run. */
  open(workspace: string, path: string): Promise<TnegaDesktopOpenResult>
  reveal(workspace: string, path: string): Promise<TnegaDesktopOpenResult>
}

export interface TnegaDesktopBrowserState {
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
}

export interface TnegaDesktopBrowserApi {
  /** Where the native view sits, in CSS pixels of the window; `null` hides it. */
  setBounds(rect: { x: number, y: number, width: number, height: number } | null): void
  navigate(url: string): void
  command(command: 'back' | 'forward' | 'reload' | 'stop' | 'state'): void
  onState(listener: (state: TnegaDesktopBrowserState) => void): () => void
  /** The agent is about to use the browser: show the panel. */
  onReveal(listener: () => void): () => void
}

declare global {
  interface Window {
    tnegaDesktop?: TnegaDesktopApi
  }
}

export {}
