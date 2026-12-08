import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, shell, utilityProcess, type NativeImage, type OpenDialogOptions } from 'electron'
import { configureProcessLauncher } from '@tnega/process-local'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultHotProfile, startWebServer, type WebServer } from '@tnega/cli'
import { DesktopBrowser, enableBrowserDebugging } from './browser.js'
import { closeDesktopRuntime, finishDesktopShutdown } from './shutdown.js'
import { installTray } from './tray.js'
import { installCompletionNotice } from './completion.js'
import { DEFAULT_TITLE_BAR_COLORS, TITLE_BAR_HEIGHT, TRAFFIC_LIGHTS, parseTitleBarColors } from './titlebar.js'
import { DEFAULT_UPDATE_FEED, UpdateController, releasePage, type UpdaterLike } from './updater.js'
import { readUpdateChannel, saveUpdateChannel } from './update-preferences.js'
import { desktopPtcAssets } from './ptc-assets.js'
import { desktopProcessLauncher } from './process-launcher.js'
import { openWorkspaceFile, revealWorkspaceFile } from './open-file.js'
import { migrateConnections } from './connections.js'
import { pageTrust } from './page-trust.js'
import electronUpdater from 'electron-updater'

let server: WebServer | undefined
let browser: DesktopBrowser | undefined
let allowedOrigin = ''
let quitting = false
let tray: ReturnType<typeof installTray> | undefined
let updates: UpdateController | undefined
let completion: ReturnType<typeof installCompletionNotice> | undefined
let mainWindow: BrowserWindow | undefined

const isMac = process.platform === 'darwin'

/** Packaged builds follow `app-update.yml`, falling back to GitHub when an unpacked bundle omits it. */
function createUpdates(): UpdateController {
  const updater: UpdaterLike | undefined = app.isPackaged ? electronUpdater.autoUpdater : undefined
  const hasUpdateConfig = app.isPackaged && Boolean(process.resourcesPath) && existsSync(join(process.resourcesPath, 'app-update.yml'))
  const preferences = join(app.getPath('userData'), 'update-preferences.json')
  const controller = new UpdateController({
    version: app.getVersion(), updater,
    ...(app.isPackaged && !hasUpdateConfig ? { feed: DEFAULT_UPDATE_FEED } : {}),
    // The ad-hoc signed Mac app (and any build without `app-update.yml`) cannot replace itself;
    // it checks the feed and points at the release download instead.
    manualInstall: isMac || !hasUpdateConfig,
    channel: readUpdateChannel(preferences),
    saveChannel: channel => saveUpdateChannel(preferences, channel),
  })
  controller.subscribe(state => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send('tnega:update-state', state)
  })
  return controller
}

/**
 * The agent's web requests (http_get, skill installs) through Chromium's
 * network stack, which follows the system proxy, PAC scripts included.
 * Node's own fetch ignores them, so GitHub fails where only a proxy reaches it.
 */
const systemProxyFetch: typeof fetch = (input, init) => net.fetch(input instanceof URL ? input.href : input, init)

function appRoot(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'tnega-runtime')
  return join(dirname(fileURLToPath(import.meta.url)), '../../..')
}

function webRoot(): string {
  const root = appRoot()
  const candidate = join(root, 'dist', 'web')
  if (!existsSync(candidate)) throw new Error(`Tnega web assets not found at ${candidate}`)
  return candidate
}

// The agent browser is driven over the local DevTools endpoint; see browser.ts.
enableBrowserDebugging()

function connectionsFile(): string {
  return join(app.getPath('userData'), 'connections.json')
}

/**
 * Only this computer's own page reaches its files, folder dialog, browser view,
 * window chrome and updates. Sessions on linked servers show inside that page.
 */
function isTrustedSender(senderUrl: string): boolean {
  return pageTrust(senderUrl, allowedOrigin) === 'local'
}

/**
 * Servers the old Settings → Connection saved move to Settings → Servers, so
 * their sessions list next to this computer's. Once; a server that cannot be
 * reached now is tried again at the next start.
 */
async function moveSavedConnections(): Promise<void> {
  const outcome = await migrateConnections({ file: connectionsFile(), localOrigin: allowedOrigin, fetcher: systemProxyFetch })
  // The page listed its servers already; show the moved ones (this happens once, just after start).
  if (outcome === 'moved') mainWindow?.webContents.reload()
}

function installDesktopHandlers(): void {
  ipcMain.handle('tnega:completion', (event, outcome: unknown) => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return false
    return completion?.notify(outcome) ?? false
  })
  ipcMain.handle('tnega:pick-folder', async event => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return undefined
    const options: OpenDialogOptions = {
      title: 'Choose a folder',
      properties: ['openDirectory', 'createDirectory'],
    }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const result = parent
      ? await dialog.showOpenDialog(parent, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? undefined : result.filePaths[0]
  })
  ipcMain.handle('tnega:reveal-workspace', async (event, path: unknown) => {
    if (!isTrustedSender(event.senderFrame?.url ?? '') || typeof path !== 'string') return
    await shell.openPath(path)
  })
  ipcMain.handle('tnega:open-file', async (event, workspace: unknown, path: unknown) => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return 'failed'
    return openWorkspaceFile(shell, workspace, path)
  })
  ipcMain.handle('tnega:reveal-file', (event, workspace: unknown, path: unknown) => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return 'failed'
    return revealWorkspaceFile(shell, workspace, path)
  })
  ipcMain.on('tnega:title-bar-colors', (event, value: unknown) => {
    // macOS has no overlay to recolour: its traffic lights follow the system.
    if (isMac || !isTrustedSender(event.senderFrame?.url ?? '')) return
    const colors = parseTitleBarColors(value)
    if (!colors) return
    BrowserWindow.fromWebContents(event.sender)?.setTitleBarOverlay({
      color: colors.background,
      symbolColor: colors.foreground,
      height: TITLE_BAR_HEIGHT,
    })
  })
  ipcMain.on('tnega:version', event => {
    event.returnValue = isTrustedSender(event.senderFrame?.url ?? '') ? app.getVersion() : ''
  })
  // The preload asks once whether to hand its page the bridge.
  ipcMain.on('tnega:page-trust', event => {
    event.returnValue = pageTrust(event.senderFrame?.url ?? '', allowedOrigin)
  })
  ipcMain.handle('tnega:update-state', event => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return undefined
    return updates?.state()
  })
  ipcMain.handle('tnega:update-check', async event => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return undefined
    return updates?.check()
  })
  ipcMain.handle('tnega:update-install', async event => {
    if (!isTrustedSender(event.senderFrame?.url ?? '')) return
    const state = updates?.state()
    if (state?.status === 'available') {
      await shell.openExternal(releasePage(state.next))
      return
    }
    if (!updates?.beginInstall()) return
    void closeAndExit({ restartIntoUpdate: true })
  })
  ipcMain.handle('tnega:update-channel', (event, channel: unknown) => {
    if (!isTrustedSender(event.senderFrame?.url ?? '') || (channel !== 'stable' && channel !== 'preview')) return undefined
    return updates?.setChannel(channel)
  })
}

async function createWindow(): Promise<void> {
  // The renderer recolours the overlay once its theme is known; start from the OS theme.
  const initial = DEFAULT_TITLE_BAR_COLORS[nativeTheme.shouldUseDarkColors ? 'dark' : 'light']
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    // Small enough to sit beside another window on a laptop screen; narrow layouts fold the panels.
    minWidth: 640,
    minHeight: 520,
    backgroundColor: initial.background,
    titleBarStyle: 'hidden',
    ...(isMac
      ? { trafficLightPosition: TRAFFIC_LIGHTS }
      : {
          titleBarOverlay: {
            color: initial.background,
            symbolColor: initial.foreground,
            height: TITLE_BAR_HEIGHT,
          },
        }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(dirname(fileURLToPath(import.meta.url)), 'preload.js'),
    },
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/u.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // The window only shows this computer's page; any other link, a server's own page included, opens in the system browser.
  const keepOnAppPages = (event: { preventDefault(): void }, url: string) => {
    if (isTrustedSender(url)) return
    event.preventDefault()
    if (/^https?:/u.test(url)) void shell.openExternal(url)
  }
  window.webContents.on('will-navigate', keepOnAppPages)
  // A redirect elsewhere does not get that page into the window either.
  window.webContents.on('will-redirect', keepOnAppPages)
  const iconDirectory = join(dirname(fileURLToPath(import.meta.url)), '../build')
  completion = installCompletionNotice(window, {
    completed: nativeImage.createFromPath(join(iconDirectory, 'completion-rain.png')),
    failed: nativeImage.createFromPath(join(iconDirectory, 'completion-storm.png')),
    waiting: nativeImage.createFromPath(join(iconDirectory, 'completion-snow.png')),
  })
  browser = new DesktopBrowser(window, event => isTrustedSender(event.senderFrame?.url ?? ''))
  server = await startWebServer({ host: '127.0.0.1', port: 0, webRoot: webRoot(), browser: browser.host, profile: defaultHotProfile(), ptcRuntime: desktopPtcAssets(appRoot()), fetch: systemProxyFetch, version: app.getVersion() })
  allowedOrigin = new URL(server.url).origin
  tray = installTray(window, trayIcon(join(iconDirectory, 'icon.png')), () => { void closeAndExit() })
  mainWindow = window
  window.on('closed', () => {
    mainWindow = undefined
    completion?.dispose()
    completion = undefined
    tray?.dispose()
    tray = undefined
    // A destroyed host has no tray to control its runtime, including on macOS.
    void closeAndExit()
  })
  window.maximize()
  await window.loadURL(allowedOrigin)
  void moveSavedConnections().catch(error => console.error(error))
}

/**
 * Windows scales the tray icon itself. The macOS menu bar and Linux status
 * areas draw the 1024px source at full size, so they get a small copy.
 */
function trayIcon(path: string): string | NativeImage {
  if (process.platform === 'win32') return path
  return nativeImage.createFromPath(path).resize({ width: isMac ? 18 : 24, quality: 'best' })
}

/** macOS keeps its standard app, Edit and Window menus: without them Cmd+C, Cmd+V and Cmd+Q do nothing. */
function applicationMenu(): Menu | null {
  if (!isMac) return null
  return Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ])
}

async function closeAndExit(options: { restartIntoUpdate?: boolean } = {}): Promise<void> {
  if (quitting) return
  quitting = true
  await finishDesktopShutdown({
    prepare: () => {
      tray?.dispose()
      tray = undefined
      // Remove the hide-on-close handler first, then close every native surface
      // immediately rather than leaving a working client during runtime cleanup.
      for (const window of BrowserWindow.getAllWindows()) window.destroy()
      updates?.stop()
    },
    closeRuntime: async () => {
      await closeDesktopRuntime(server)
      server = undefined
    },
    closeBrowser: async () => {
      await browser?.dispose()
      browser = undefined
    },
    finish: () => {
      // A downloaded update installs on exit; the update button also relaunches.
      if (options.restartIntoUpdate && updates?.ready()) {
        updates.install()
        return true
      }
      if (updates?.installOnExit()) return true
      app.exit(0)
      return false
    },
    forceExit: () => app.exit(0),
    reportError: error => console.error(error),
  })
}

app.whenReady().then(async () => {
  if (process.platform === 'win32') {
    const restoreLauncher = configureProcessLauncher(desktopProcessLauncher(utilityProcess.fork, process.execPath))
    app.once('will-quit', restoreLauncher)
  }
  Menu.setApplicationMenu(applicationMenu())
  installDesktopHandlers()
  updates = createUpdates()
  await createWindow()
  updates.start()
  // Clicking the Dock icon brings back a window that closing only hid.
  app.on('activate', () => {
    if (quitting) return
    if (!mainWindow) {
      void createWindow()
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}).catch(error => {
  console.error(error)
  app.quit()
})

app.on('window-all-closed', () => {
  void closeAndExit()
})

app.on('before-quit', event => {
  if (quitting) return
  event.preventDefault()
  void closeAndExit()
})
