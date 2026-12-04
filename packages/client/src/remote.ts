/**
 * Workspaces on a linked tnega server, as this computer's page addresses them.
 *
 * This computer's host links servers (`@tnega/server-links`) and forwards
 * `/api/remote/<server id>/api/…` to them with the person's token. The page
 * keeps one list of workspaces: this computer's own paths, and each linked
 * server's written `@<server id>:<path on that server>`. Every workspace-
 * scoped request carries its workspace in the `workspace` query parameter,
 * so one fetch wrapper sends each request to the machine its workspace is on
 * and the rest of the page does not need to know.
 */

/** A server this computer's host is linked to (`GET /api/servers`). */
export interface LinkedServer {
  id: string
  label: string
  url: string
  /** The server asks people to sign in. */
  signIn: boolean
  /** This computer can use it now (signed in, or no sign-in needed). */
  signedIn: boolean
  login?: string
  /** Its workspaces for this person when last seen, without the `@id:` prefix. */
  workspaces?: string[]
  defaultWorkspace?: string
}

/** Where forwarded requests go on this computer's host. */
export const REMOTE_BASE = '/api/remote/'
/** Header on a forwarded request that failed on this computer: `unreachable` or `signed-out`. */
export const REMOTE_STATE_HEADER = 'x-tnega-remote'

const REMOTE = /^@([\w-]{1,64}):(.+)$/su

/** The page's name for `path` on server `serverId`. */
export function remoteWorkspace(serverId: string, path: string): string {
  return `@${serverId}:${path}`
}

/** Which machine a workspace is on: `server` is absent for this computer's own. */
export function parseWorkspace(workspace: string): { server?: string; path: string } {
  const match = REMOTE.exec(workspace)
  return match ? { server: match[1]!, path: match[2]! } : { path: workspace }
}

export function isRemoteWorkspace(workspace: string | undefined): boolean {
  return workspace !== undefined && REMOTE.test(workspace)
}

/** The base URL of a client that talks to one linked server through this computer's host. */
export function remoteBase(serverId: string): string {
  return `${REMOTE_BASE}${encodeURIComponent(serverId)}`
}

/**
 * `/api/…?workspace=@id:/path` → `/api/remote/id/api/…?workspace=/path`; any
 * other URL is returned as it is. Only same-origin paths are rewritten.
 */
export function routeRequest(input: string): string {
  if (!input.startsWith('/api/')) return input
  const query = input.indexOf('?')
  if (query < 0) return input
  const params = new URLSearchParams(input.slice(query + 1))
  const workspace = params.get('workspace')
  if (!workspace) return input
  const { server, path } = parseWorkspace(workspace)
  if (!server) return input
  params.set('workspace', path)
  return `${remoteBase(server)}${input.slice(0, query)}?${params.toString()}`
}

/** A `fetch` that sends each workspace-scoped request to the machine its workspace is on. */
export function routingFetch(base?: typeof fetch): typeof fetch {
  return (input, init) => {
    const target = typeof input === 'string' ? routeRequest(input) : input
    return (base ?? globalThis.fetch)(target, init)
  }
}
