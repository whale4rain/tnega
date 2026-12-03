import { Menu, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron'

interface TrayWindow {
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown
  removeListener(event: 'close', listener: (event: { preventDefault(): void }) => void): unknown
  hide(): void
  show(): void
  restore(): void
  focus(): void
  isMinimized(): boolean
}

export interface TrayOptions {
  /** Shown when a remote server is active so the user can always return to this computer. */
  onSwitchLocal?: () => void
}

export function installTray(window: TrayWindow, icon: string | NativeImage, quit: () => void, options: TrayOptions = {}) {
  const tray = new Tray(icon)
  const hide = (event: { preventDefault(): void }) => {
    event.preventDefault()
    window.hide()
  }
  const restore = () => {
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  }
  const setRemote = (remoteLabel?: string) => {
    const items: MenuItemConstructorOptions[] = [
      { label: 'Show Tnega', click: restore },
      ...(remoteLabel && options.onSwitchLocal
        ? [{
            label: 'Back to this computer',
            click: () => {
              restore()
              options.onSwitchLocal?.()
            },
          }]
        : []),
      { type: 'separator' },
      { label: 'Exit Tnega', click: quit },
    ]
    tray.setContextMenu(Menu.buildFromTemplate(items))
  }
  tray.setToolTip('Tnega')
  setRemote()
  tray.on('click', restore)
  window.on('close', hide)
  return {
    tray,
    setRemote,
    dispose: () => {
      window.removeListener('close', hide)
      tray.removeAllListeners()
      tray.destroy()
    },
  }
}
