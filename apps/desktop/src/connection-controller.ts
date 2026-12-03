import {
  activeServer,
  addServer,
  checkServer,
  CONNECT_TIMEOUT_MS,
  ConnectionError,
  LOAD_TIMEOUT_MS,
  LOCAL,
  readConnections,
  removeServer,
  saveConnections,
  serverOrigin,
  useConnection,
  type Connections,
  type ServerConnection,
} from './connections.js'

/** Wait briefly before showing the connecting splash so a healthy server never flickers. */
export const CONNECTING_SPLASH_DELAY_MS = 300

export interface ConnectionWindow {
  loadURL(url: string): Promise<void>
  isDestroyed(): boolean
  webContents: {
    stop(): void
  }
}

export interface ConnectionControllerOptions {
  file: string
  fetcher: typeof fetch
  onHideBrowser?: () => void
  onRemoteChanged?: (label: string | undefined) => void
  connectTimeoutMs?: number
  loadTimeoutMs?: number
  connectingSplashDelayMs?: number
}

export interface ConnectionStateSnapshot {
  active: string
  servers: ServerConnection[]
  error?: string
}

type ProbeOutcome = { ok: true } | { ok: false; error: unknown }

interface StartupProbe {
  serverId: string
  controller: AbortController
  promise: Promise<ProbeOutcome>
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Local URL that renders the desktop connecting splash with a "Back to this computer" escape. */
export function connectingSplashUrl(localOrigin: string, label: string): string {
  return `${localOrigin}/?connecting=${encodeURIComponent(label)}`
}

/**
 * Loads `url` in `window` with a hard ceiling and cancellation support so a stalled
 * remote server can never freeze the desktop window for Chromium's 60s+ socket timeout.
 */
export async function loadURLWithTimeout(
  window: ConnectionWindow,
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted')
  const loading = window.loadURL(url)
  // Stopping a load makes Electron reject its promise later; swallow if we already rejected.
  loading.catch(() => {})
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      action()
    }
    const stop = () => {
      if (!window.isDestroyed()) window.webContents.stop()
    }
    const onAbort = () => {
      stop()
      finish(() => reject(signal?.reason ?? new Error('Aborted')))
    }
    const timer = setTimeout(() => {
      stop()
      finish(() => reject(new ConnectionError(`Timed out loading ${url}`)))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    loading.then(
      () => finish(resolve),
      reason => finish(() => reject(reason)),
    )
  })
}

/**
 * Owns the desktop window's active connection (this computer vs a saved remote server):
 * parallel startup probing, bounded timeouts, automatic fallback to local on failure,
 * and instant cancellation whenever the user switches back to this computer.
 */
export class ConnectionController {
  private connections: Connections = LOCAL
  private error: string | undefined
  private window: ConnectionWindow | undefined
  private localOrigin = ''
  private attempt = 0
  private pendingAbort: AbortController | undefined
  private loadingRemoteAttempt: number | undefined
  private startupProbe: StartupProbe | undefined

  private readonly connectTimeoutMs: number
  private readonly loadTimeoutMs: number
  private readonly connectingSplashDelayMs: number

  constructor(private readonly options: ConnectionControllerOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.loadTimeoutMs = options.loadTimeoutMs ?? LOAD_TIMEOUT_MS
    this.connectingSplashDelayMs = options.connectingSplashDelayMs ?? CONNECTING_SPLASH_DELAY_MS
  }

  activeServer(): ServerConnection | undefined {
    return activeServer(this.connections)
  }

  state(): ConnectionStateSnapshot {
    return {
      active: this.connections.active,
      servers: this.connections.servers,
      ...(this.error ? { error: this.error } : {}),
    }
  }

  /**
   * Reads saved connections and begins probing the active remote server immediately,
   * so the check runs in parallel with starting this computer's local web server.
   */
  beginStartupProbe(): void {
    this.abortPending()
    this.connections = readConnections(this.options.file)
    const server = activeServer(this.connections)
    this.options.onRemoteChanged?.(server?.label)
    if (!server) return
    const controller = new AbortController()
    const promise: Promise<ProbeOutcome> = checkServer(server.url, this.options.fetcher, {
      timeoutMs: this.connectTimeoutMs,
      signal: controller.signal,
    }).then(
      () => ({ ok: true as const }),
      error => ({ ok: false as const, error }),
    )
    this.startupProbe = { serverId: server.id, controller, promise }
  }

  /** Attaches the main window and local origin, then loads local or the checked remote server. */
  async openInitial(window: ConnectionWindow, localOrigin: string): Promise<void> {
    this.window = window
    this.localOrigin = localOrigin
    const server = activeServer(this.connections)
    if (!server) {
      await window.loadURL(localOrigin)
      return
    }
    const probe = this.startupProbe?.serverId === server.id ? this.startupProbe : undefined
    this.startupProbe = undefined
    await this.openRemote(window, server, probe)
  }

  async add(label: string, url: string): Promise<{ state: ConnectionStateSnapshot; id: string } | { error: string }> {
    try {
      await checkServer(serverOrigin(url), this.options.fetcher)
      // Added to the list as it is now: a remove or switch made during the check is kept.
      const added = addServer(this.connections, label, url)
      this.connections = added.connections
      saveConnections(this.options.file, this.connections)
      return { state: this.state(), id: added.server.id }
    } catch (error) {
      if (error instanceof ConnectionError) return { error: error.message }
      throw error
    }
  }

  remove(id: string, parent?: ConnectionWindow): ConnectionStateSnapshot {
    const wasActive = this.connections.active === id
    this.connections = removeServer(this.connections, id)
    saveConnections(this.options.file, this.connections)
    if (wasActive) {
      this.abortPending()
      this.attempt += 1
      this.error = undefined
      this.options.onRemoteChanged?.(undefined)
      const target = parent ?? this.window
      if (target) setTimeout(() => { void this.loadLocal(target) }, 0)
    }
    return this.state()
  }

  async use(id: string, parent?: ConnectionWindow): Promise<{ state: ConnectionStateSnapshot } | { error: string }> {
    const target = parent ?? this.window
    if (id === 'local') {
      this.abortPending()
      this.attempt += 1
      this.connections = useConnection(this.connections, 'local')
      saveConnections(this.options.file, this.connections)
      this.error = undefined
      this.options.onRemoteChanged?.(undefined)
      // Answer first: the page that asked is about to be replaced.
      if (target) setTimeout(() => { void this.loadLocal(target) }, 0)
      return { state: this.state() }
    }

    const server = this.connections.servers.find(entry => entry.id === id)
    if (!server) return { error: 'No such server' }

    this.abortPending()
    const attemptId = ++this.attempt
    const controller = new AbortController()
    this.pendingAbort = controller

    try {
      await checkServer(server.url, this.options.fetcher, {
        timeoutMs: this.connectTimeoutMs,
        signal: controller.signal,
      })
    } catch (error) {
      if (this.attempt !== attemptId || controller.signal.aborted) return { state: this.state() }
      if (error instanceof ConnectionError) return { error: error.message }
      throw error
    }

    if (this.attempt !== attemptId) return { state: this.state() }
    // Re-check in case the server was forgotten while probing.
    const current = this.connections.servers.find(entry => entry.id === id)
    if (!current) return { error: 'No such server' }

    this.connections = useConnection(this.connections, id)
    saveConnections(this.options.file, this.connections)
    this.error = undefined
    this.options.onRemoteChanged?.(current.label)
    // Answer first: the page that asked is about to be replaced.
    if (target) setTimeout(() => { void this.loadCheckedRemote(attemptId, target, current, controller) }, 0)
    return { state: this.state() }
  }

  /** Immediately abandons any remote server (or in-flight connection) and returns to this computer. */
  async switchToLocal(reason?: string): Promise<void> {
    this.abortPending()
    this.attempt += 1
    this.connections = useConnection(this.connections, 'local')
    saveConnections(this.options.file, this.connections)
    this.error = reason
    this.options.onRemoteChanged?.(undefined)
    if (this.window) await this.loadLocal(this.window)
  }

  /** Handles a main-frame load failure (e.g. reloading a remote server after it went offline). */
  handleDidFailLoad(errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean): void {
    if (!isMainFrame || errorCode === -3) return
    if (this.loadingRemoteAttempt === this.attempt) return
    const server = activeServer(this.connections)
    if (!server) return
    const failedOrigin = validatedURL ? originOf(validatedURL) : undefined
    if (validatedURL && !validatedURL.startsWith('chrome-error://') && failedOrigin !== server.url) return
    void this.switchToLocal(`Could not open ${server.label}: ${errorDescription || `error ${errorCode}`}`)
  }

  /** Handles a remote server answering with an HTTP error page (such as 502/503/504 from a proxy). */
  handleDidNavigate(url: string, httpResponseCode: number, httpStatusText = ''): void {
    if (httpResponseCode < 400) return
    const server = activeServer(this.connections)
    if (!server) return
    if (originOf(url) !== server.url) return
    const status = httpStatusText ? `${httpResponseCode} ${httpStatusText}` : String(httpResponseCode)
    void this.switchToLocal(`Could not open ${server.label}: ${server.url} answered ${status}`)
  }

  dispose(): void {
    this.abortPending()
    this.window = undefined
  }

  private abortPending(): void {
    this.pendingAbort?.abort()
    this.pendingAbort = undefined
    this.startupProbe?.controller.abort()
    this.startupProbe = undefined
    this.loadingRemoteAttempt = undefined
  }

  private async loadLocal(window: ConnectionWindow): Promise<void> {
    if (!this.localOrigin || window.isDestroyed()) return
    window.webContents.stop()
    try {
      await window.loadURL(this.localOrigin)
    } catch {
      // Window destroyed or superseded by another navigation.
    }
  }

  private async openRemote(window: ConnectionWindow, server: ServerConnection, existingProbe?: StartupProbe): Promise<void> {
    this.abortPending()
    const attemptId = ++this.attempt
    const controller = existingProbe?.controller ?? new AbortController()
    this.pendingAbort = controller
    this.options.onHideBrowser?.()
    this.options.onRemoteChanged?.(server.label)

    const splashTimer = setTimeout(() => {
      if (this.attempt !== attemptId || window.isDestroyed() || !this.localOrigin) return
      void window.loadURL(connectingSplashUrl(this.localOrigin, server.label)).catch(() => {})
    }, this.connectingSplashDelayMs)

    const outcome: ProbeOutcome = existingProbe
      ? await existingProbe.promise
      : await checkServer(server.url, this.options.fetcher, {
          timeoutMs: this.connectTimeoutMs,
          signal: controller.signal,
        }).then(
          () => ({ ok: true as const }),
          error => ({ ok: false as const, error }),
        )
    clearTimeout(splashTimer)

    if (this.attempt !== attemptId || window.isDestroyed()) return
    if (!outcome.ok) {
      await this.fallbackToLocal(attemptId, server, outcome.error)
      return
    }
    await this.loadCheckedRemote(attemptId, window, server, controller)
  }

  private async loadCheckedRemote(
    attemptId: number,
    window: ConnectionWindow,
    server: ServerConnection,
    controller: AbortController,
  ): Promise<void> {
    if (this.attempt !== attemptId || window.isDestroyed()) return
    this.options.onHideBrowser?.()
    this.loadingRemoteAttempt = attemptId
    try {
      await loadURLWithTimeout(window, server.url, this.loadTimeoutMs, controller.signal)
      if (this.attempt !== attemptId) return
      this.error = undefined
    } catch (error) {
      if (this.attempt !== attemptId || window.isDestroyed()) return
      await this.fallbackToLocal(attemptId, server, error)
    } finally {
      if (this.loadingRemoteAttempt === attemptId) this.loadingRemoteAttempt = undefined
      if (this.pendingAbort === controller) this.pendingAbort = undefined
    }
  }

  private async fallbackToLocal(attemptId: number, server: ServerConnection, error: unknown): Promise<void> {
    if (this.attempt !== attemptId) return
    await this.switchToLocal(`Could not open ${server.label}: ${errorMessage(error)}`)
  }
}
