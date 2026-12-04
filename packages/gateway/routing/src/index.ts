import { createHash } from 'node:crypto'
import { leaseKeys, type NodeInfo } from '@tnega/leases'

/**
 * `@tnega/gateway-routing`: what a gateway and an agent node agree on about
 * where a request runs (v2 gateway design §2.2, §2.4). The gateway picks the
 * node; the agent node checks it owns the key before it serves. Both read the
 * key from the request the same way, here.
 */

/** An agent node's answer when it does not own the request's key: the gateway asks the owner instead. */
export const MISDIRECTED = 421

/** On a {@link MISDIRECTED} answer: the id of the node that owns the key, when someone does. */
export const OWNER_HEADER = 'x-tnega-owner'

/**
 * The key a request needs an owner for, or undefined when any agent node may
 * serve it (sign-in, settings, lists with no workspace).
 *
 * A request about a workspace (its sessions, runs, approvals, files,
 * processes, projects) needs the node that owns that person's box for the
 * workspace: the box key, so a run and its box's daemon link always meet on
 * one node, whether or not the server runs boxes.
 */
export function ownerKey(url: URL, accountId: string | undefined): string | undefined {
  if (!accountId || !url.pathname.startsWith('/api/')) return undefined
  const workspace = url.searchParams.get('workspace')
  if (!workspace) return undefined
  // The box key, as the box pool keys the box: the two must meet on one node. Two spellings of one folder are one key.
  return leaseKeys.box(accountId, workspace)
}

const RUN_STREAM = /^\/api\/sessions\/([^/]+)\/(runs|attach)$/

/**
 * Where to pick up a run's stream after it was cut (v2 gateway design §2.5):
 * for `POST /api/sessions/:id/runs` (or an earlier pickup), the session's
 * `attach` path, which the node that owns the session now answers with the
 * rest of the run. Undefined for any other request.
 */
export function attachPath(method: string, pathname: string): string | undefined {
  if (method.toUpperCase() !== 'POST') return undefined
  const match = RUN_STREAM.exec(pathname)
  return match ? `/api/sessions/${match[1]}/attach` : undefined
}

/** Nodes a gateway may send work to: live agent nodes with a private door that are not draining. */
export function servingNodes(nodes: readonly NodeInfo[]): NodeInfo[] {
  return nodes.filter(node => node.role !== 'gateway' && !node.draining && node.internalUrl !== '')
}

function score(key: string, nodeId: string): bigint {
  return BigInt(`0x${createHash('sha256').update(`${key}\0${nodeId}`).digest('hex').slice(0, 16)}`)
}

/**
 * The node a key nobody owns goes to: rendezvous hashing over the serving
 * nodes, so every gateway picks the same one for a key, and a node joining
 * or leaving moves only its share of keys. Undefined when none can serve.
 */
export function placeKey(key: string, nodes: readonly NodeInfo[]): NodeInfo | undefined {
  let best: NodeInfo | undefined
  let bestScore = -1n
  for (const node of servingNodes(nodes)) {
    const value = score(key, node.id)
    if (value > bestScore) {
      best = node
      bestScore = value
    }
  }
  return best
}

export const name = '@tnega/gateway-routing'
