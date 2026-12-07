import { resolve } from 'node:path'
import type { ServerContext } from './context.js'
import { canonicalWorkspace } from './support.js'

/**
 * What an agent node keeps for a workspace it serves (v2 gateway design
 * §2.7): resident agents, runs in flight, a Project host. The node keeps the
 * workspace's key while any of it works, and drops all of it when the key
 * goes, so the Session writer leases are free before another node opens the
 * same Sessions.
 */
function prefix(workspace: string): string {
  return `${canonicalWorkspace(workspace)}\0`
}

/** Whether something on this node still works in `workspace`: a run, or a Project host. */
export function workspaceBusy(context: ServerContext, workspace: string): boolean {
  const start = prefix(workspace)
  for (const key of context.activeRuns.keys()) if (key.startsWith(start)) return true
  return context.projectHosts?.has(resolve(workspace)) === true
}

/** Stop and drop everything this node keeps for `workspace`. */
export async function leaveWorkspace(context: ServerContext, workspace: string): Promise<void> {
  const start = prefix(workspace)
  for (const [key, controller] of context.activeRuns) {
    if (key.startsWith(start)) controller.abort(new Error('this workspace moved to another node'))
  }
  const residents = [...(context.residentAgents ?? [])].filter(([key]) => key.startsWith(start))
  for (const [key] of residents) context.residentAgents?.delete(key)
  const project = context.projectHosts?.get(resolve(workspace))
  if (project) context.projectHosts?.delete(resolve(workspace))
  await Promise.all([
    ...residents.map(([, entry]) => entry.dispose()),
    ...(project ? [project.host.dispose()] : []),
  ])
}

/** How long a draining node waits for its runs before it stops anyway (v2 gateway design §2.8). */
export const DEFAULT_DRAIN_MS = 10 * 60_000

/** What draining needs of `ctx.ownedKeys`. */
export interface DrainableKeys {
  drain(): Promise<void>
  tick(): Promise<void>
  readonly drained: boolean
}

/**
 * Drain an agent node before it stops (a deploy): it takes no new work,
 * lets each workspace go once nothing runs there (Projects with nothing
 * running are unmounted even while a window watches them), and answers
 * whether it got to hold nothing before `deadlineMs`. A run still going at
 * the deadline is left to the stop: its turn reads as interrupted, and the
 * node that takes the workspace next picks it up.
 */
export async function drainNode(context: ServerContext, keys: DrainableKeys, options: { deadlineMs?: number; pollMs?: number } = {}): Promise<boolean> {
  const end = performance.now() + (options.deadlineMs ?? DEFAULT_DRAIN_MS)
  await keys.drain()
  for (;;) {
    for (const [path, entry] of [...context.projectHosts ?? []]) {
      await entry.host.unmountIdle(0, Date.now(), { evenWatched: true }).catch(() => [])
      if (entry.host.mountedCount() === 0 && context.projectHosts?.get(path) === entry) {
        context.projectHosts.delete(path)
        await entry.host.dispose().catch(() => undefined)
      }
    }
    await keys.tick()
    if (keys.drained || performance.now() >= end) return keys.drained
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 500))
  }
}
