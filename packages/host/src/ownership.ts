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
