import { isRemoteWorkspace, parseWorkspace, remoteWorkspace, type LinkedServer } from '@tnega/client/remote'
import { ApiError, api, serverApi } from './api'
import { hostFromInfo, type Host } from './host'

export { isRemoteWorkspace, parseWorkspace, remoteWorkspace, type LinkedServer }

/**
 * A linked server as the session list shows it:
 * - `ready`: its workspaces came back just now;
 * - `away`: it did not answer, so the list shows its workspaces from last time;
 * - `signed-out`: it wants this computer to sign in (again).
 */
export type ServerState = 'ready' | 'away' | 'signed-out'

export interface ServerSource {
  server: LinkedServer
  state: ServerState
  /** Its workspaces as the page names them (`@id:/path`). */
  workspaces: string[]
  defaultWorkspace?: string
  /** Why it is away, for the tooltip. */
  error?: string
}

function errorOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** One server: ask for its workspaces; on failure keep last time's. */
export async function loadSource(server: LinkedServer): Promise<ServerSource> {
  const cached = (server.workspaces ?? []).map(path => remoteWorkspace(server.id, path))
  const cachedDefault = server.defaultWorkspace ? { defaultWorkspace: remoteWorkspace(server.id, server.defaultWorkspace) } : {}
  if (!server.signedIn) return { server, state: 'signed-out', workspaces: cached, ...cachedDefault }
  try {
    const result = await serverApi(server.id).workspaces()
    const workspaces = result.workspaces.map(path => remoteWorkspace(server.id, path))
    const fallback = result.defaultWorkspace ? remoteWorkspace(server.id, result.defaultWorkspace) : undefined
    // A member's default is their home, already listed; an owner's scratch folder is not, and stays on the server.
    return { server, state: 'ready', workspaces, ...(fallback && workspaces.includes(fallback) ? { defaultWorkspace: fallback } : {}) }
  } catch (reason) {
    if (reason instanceof ApiError && reason.status === 401) return { server, state: 'signed-out', workspaces: cached, ...cachedDefault }
    return { server, state: 'away', workspaces: cached, ...cachedDefault, error: errorOf(reason) }
  }
}

/** Every linked server with its workspaces. A host with no linked servers (or a server, which links none) gives none. */
export async function loadSources(): Promise<ServerSource[]> {
  let servers: LinkedServer[]
  try {
    servers = (await api.servers()).servers
  } catch {
    return []
  }
  return Promise.all(servers.map(loadSource))
}

/** The source a workspace belongs to; `undefined` for this computer's own. */
export function sourceOf(sources: readonly ServerSource[], workspace: string | undefined): ServerSource | undefined {
  if (!workspace) return undefined
  const { server } = parseWorkspace(workspace)
  return server ? sources.find(source => source.server.id === server) : undefined
}

/**
 * What a linked server offers a page on this computer. Its terminal and
 * browser run on the server's machine and are not forwarded, and its folder
 * dialog would open over there, so only listing its folders stays.
 */
export async function loadServerHost(serverId: string, signal?: AbortSignal): Promise<Host> {
  const host = hostFromInfo(await serverApi(serverId).info(signal))
  return { ...host, features: { ...host.features, folderPicker: false, terminal: false, browser: false } }
}

/** How a source's state reads next to its name. */
export function stateText(state: ServerState): string | undefined {
  if (state === 'away') return 'offline'
  if (state === 'signed-out') return 'signed out'
  return undefined
}
