import { createClient } from '@tnega/client/api'
import { remoteBase, routingFetch } from '@tnega/client/remote'

export { ApiError, parseSseFrame, SpeechRequestError } from '@tnega/client/api'
export type { VoiceTurnEvent, VoiceTurnRequest } from '@tnega/client/api'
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

/**
 * Same-origin `fetch` that sends a request for a workspace on a linked server
 * through this computer's host (`/api/remote/<id>/…`); every other request
 * stays with the host that served the page.
 */
export const routedFetch = routingFetch()

/** Same-origin client: the page is served by the tnega server it talks to, which forwards linked servers' workspaces. */
const client = createClient({ fetch: routedFetch })

const serverClients = new Map<string, ReturnType<typeof createClient>['api']>()

/**
 * A client for one linked server, through this computer's host, for calls
 * that name no workspace: its settings, its features, its folders.
 */
export function serverApi(serverId: string): ReturnType<typeof createClient>['api'] {
  let found = serverClients.get(serverId)
  if (!found) {
    found = createClient({ baseUrl: remoteBase(serverId) }).api
    serverClients.set(serverId, found)
  }
  return found
}

export const api = {
  ...client.api,
  pickFolder: async (): Promise<string | undefined> => {
    const dialog = desktopFolderDialog()
    if (dialog) return dialog()
    return (await client.api.folderPicker()).path
  },
}

export const fetchWorkspaceFile = client.fetchWorkspaceFile

/** Turn one recording into text on the host that serves the workspace (the composer's microphone). */
export const transcribe = client.transcribe

/** Voice mode: one spoken turn with the talker, and speech for its words. */
export const streamVoiceTurn = client.streamVoiceTurn
export const speak = client.speak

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
