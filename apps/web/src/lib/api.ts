import { createClient } from '@tnega/client/api'

export { ApiError, parseSseFrame } from '@tnega/client/api'
export type { BackgroundJob, BackgroundProcess, ConfigPatch, DirectoryEntry, SessionPatch, SideChatEvent, SideChatRequest, TextFile } from '@tnega/client/api'

/** The desktop app's native folder dialog: only on this computer's own page, never a server's. */
export function desktopFolderDialog(): (() => Promise<string | undefined>) | undefined {
  const desktop: unknown = Reflect.get(globalThis, 'tnegaDesktop')
  if (!desktop || typeof desktop !== 'object') return undefined
  const pick: unknown = Reflect.get(desktop, 'pickFolder')
  if (typeof pick !== 'function') return undefined
  return async () => {
    const path: unknown = await Reflect.apply(pick, desktop, [])
    return typeof path === 'string' && path ? path : undefined
  }
}

/** Same-origin client: the page is served by the tnega server it talks to. */
const client = createClient()

export const api = {
  ...client.api,
  pickFolder: async (): Promise<string | undefined> => {
    const dialog = desktopFolderDialog()
    if (dialog) return dialog()
    return (await client.api.folderPicker()).path
  },
}

export const fetchWorkspaceFile = client.fetchWorkspaceFile

/**
 * Start an Agent Run and feed each SSE frame to `onEvent` until the server
 * closes the stream. Aborting `signal` disconnects, which the server treats
 * as a user cancel.
 */
export const streamRun = client.streamRun
export const attachRun = client.attachRun

/** Ask a side question (`/btw`, the temporary chat); nothing is saved. */
export const streamSideChat = client.streamSideChat

/** Save a fetched file through the browser's download flow. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
