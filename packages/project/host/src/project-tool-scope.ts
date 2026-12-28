import { scopeTools } from '@tnega/agent'
import type { Context } from '@tnega/core'
import type { ThreadRecord } from '@tnega/thread'
import type { ToolGuard } from '@tnega/tools'

/**
 * Explicit coordination surface. New capabilities belong to execution Threads
 * until deliberately admitted here; investigation and deliverables never do.
 */
const COORDINATOR_TOOLS: ReadonlySet<string> = new Set([
  'now',
  'read_project',
  'write_memory',
  'index_resource',
  'spawn_thread',
  'list_threads',
  'send_thread_message',
  'send_project_message',
  'ask_user',
  'close_decision',
  'react_to_message',
  'decide_thread_approval',
  'create_routine',
  'update_routine',
  'list_routines',
  // Isolated orchestration only: nested calls pass the same role guard.
  'run_code',
])

/**
 * Routines are scheduled by the coordinator; a thread is one run, not a
 * scheduler. A thread keeps shared memory through the `memory` tool's
 * "project" scope, which reads and writes the same records as `write_memory`.
 */
const THREAD_HIDDEN: ReadonlySet<string> = new Set([
  'write_memory',
  'create_routine',
  'update_routine',
  'list_routines',
])

export type ProjectAgentRole =
  /** `extra`: tools a project extension admits to the coordinator (a server extension's routing tools); `hidden`: ones it keeps from it. */
  | { kind: 'coordinator'; extra?: ReadonlySet<string>; hidden?: ReadonlySet<string> }
  /** `hidden`: coordinator-only tools of project extensions. */
  | { kind: 'thread'; canSpawn: boolean; hidden?: ReadonlySet<string> }

/**
 * `hiddenHere`: tools a project extension keeps from this agent (a
 * coordinator that routes through its own tools, a thread whose job never
 * needs them), on top of a thread's coordinator-only ones.
 */
export function projectAgentRole(record: ThreadRecord, maxDepth: number, coordinatorExtra?: ReadonlySet<string>, hiddenHere?: ReadonlySet<string>): ProjectAgentRole {
  if (record.parentId === undefined) {
    return {
      kind: 'coordinator',
      ...(coordinatorExtra?.size ? { extra: coordinatorExtra } : {}),
      ...(hiddenHere?.size ? { hidden: hiddenHere } : {}),
    }
  }
  const canSpawn = record.depth < maxDepth
  const hidden = new Set([...coordinatorExtra ?? [], ...hiddenHere ?? []])
  return hidden.size ? { kind: 'thread', canSpawn, hidden } : { kind: 'thread', canSpawn }
}

/** Whether a tool is part of this role's model-visible surface. */
export function toolVisible(role: ProjectAgentRole, name: string): boolean {
  if (role.kind === 'coordinator') return (COORDINATOR_TOOLS.has(name) || role.extra?.has(name) === true) && role.hidden?.has(name) !== true
  if (THREAD_HIDDEN.has(name) || role.hidden?.has(name) === true) return false
  return role.canSpawn || name !== 'spawn_thread'
}

/**
 * Scope one Agent's tool surface to its role. Every request carries only the
 * tools the role uses, which keeps the prompt prefix small and stable for
 * provider caches; the matching guard keeps a hidden tool from being called
 * by name or from inside code mode.
 */
export function scopeAgentTools(agentCtx: Context, role: ProjectAgentRole): void {
  scopeTools(agentCtx, name => toolVisible(role, name))
}

export function projectToolGuard(roleOf: (agentId: string) => ProjectAgentRole | undefined): ToolGuard {
  return request => {
    const agentId = request.options.agentId
    if (!agentId) return undefined
    const role = roleOf(agentId)
    if (!role || toolVisible(role, request.name)) return undefined
    // A tool an extension hid from this coordinator: spawn_thread may be one of them.
    if (role.kind === 'coordinator' && role.hidden?.has(request.name)) return `${request.name} is not available in this project.`
    return role.kind === 'coordinator'
      ? `${request.name} is not available to the coordinator; dispatch this work to a thread with spawn_thread.`
      : `${request.name} is not available in this thread.`
  }
}
