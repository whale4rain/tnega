import { useSyncExternalStore } from 'react'
import type { PlanPayload } from './types'
import type { Entry, ToolView } from './timeline'
import { needsAttention, presentTool } from './tools'
import { draftReviewOf, lastPullUrl, type DraftReview } from './pulls-api'

/**
 * What the side panel's Overview shows about the open session: its plan, what
 * it made, the helpers it started and what went wrong (docs/design/app.md,
 * "Side panel"). The conversation derives it from its transcript and publishes
 * it here; the panel reads it. One session at a time: the one on screen.
 */
export interface RunOverview {
  /** `workspace\nsessionId` of the session it describes. */
  key: string
  running: boolean
  plan?: PlanPayload | undefined
  made: { files: Array<{ path: string; additions?: number; deletions?: number }>; outputs: string[] }
  helpers: Array<{ id?: string | undefined; label: string; status: 'starting' | 'running' | 'ready' | 'failed'; detail: string }>
  problems: Array<{ title: string; detail: string }>
  /** The last GitHub pull request the session opened or named: the Pull request tab shows it. */
  pullRequest?: string | undefined
  /** The last draft review tnega wrote with `draft_review`; its link also counts as the pull request. */
  review?: DraftReview | undefined
}

let current: RunOverview | undefined
const listeners = new Set<() => void>()

export function publishOverview(next: RunOverview | undefined): void {
  if (sameOverview(current, next)) return
  current = next
  for (const listener of listeners) listener()
}

export function useOverview(): RunOverview | undefined {
  return useSyncExternalStore(subscribe, read, read)
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function read(): RunOverview | undefined {
  return current
}

function sameOverview(a: RunOverview | undefined, b: RunOverview | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The Overview of a transcript: every changed file once, the helpers newest first, failures a person should see. */
export function overviewOf(key: string, entries: readonly Entry[], running: boolean, plan: PlanPayload | undefined): RunOverview {
  const files = new Map<string, { path: string; additions?: number; deletions?: number }>()
  const outputs: string[] = []
  const helpers: RunOverview['helpers'] = []
  const problems: RunOverview['problems'] = []
  let pullRequest: string | undefined
  let review: DraftReview | undefined
  for (const entry of entries) {
    if (entry.kind !== 'agent') continue
    for (const block of entry.blocks) {
      if (block.kind === 'files') {
        for (const file of block.files) {
          const before = files.get(file.path)
          files.set(file.path, {
            path: file.path,
            ...(file.additions !== undefined || before?.additions !== undefined ? { additions: (before?.additions ?? 0) + (file.additions ?? 0) } : {}),
            ...(file.deletions !== undefined || before?.deletions !== undefined ? { deletions: (before?.deletions ?? 0) + (file.deletions ?? 0) } : {}),
          })
        }
      } else if (block.kind === 'text') {
        pullRequest = lastPullUrl(block.text) ?? pullRequest
      } else if (block.kind === 'tool') {
        pullRequest = lastPullUrl(outputText(block.tool.output)) ?? pullRequest
        if (block.tool.name === 'draft_review' && block.tool.status === 'ok') {
          const next = draftReviewOf(block.tool.args)
          if (next) {
            review = next
            pullRequest = next.url
          }
        }
        if (block.tool.name === 'send_file') outputs.push(...sentPaths(block.tool))
        if (needsAttention(block.tool)) {
          const { verb, target } = presentTool(block.tool)
          problems.push({ title: `${verb}${target ? ` ${target}` : ''}`, detail: firstLine(block.tool.error ?? 'Failed') })
        }
      } else if (block.kind === 'subagent') {
        const agent = block.agent
        helpers.push({
          ...(agent.id ? { id: agent.id } : {}),
          label: agent.label,
          status: agent.status,
          detail: agent.error ? firstLine(agent.error) : agent.status === 'ready' ? firstLine(agent.replies.at(-1) ?? 'Finished') : agent.task && agent.task !== agent.label ? firstLine(agent.task) : 'Working',
        })
      } else if (block.kind === 'notice' && block.tone === 'error') {
        problems.push({ title: firstLine(block.text), detail: '' })
      }
    }
  }
  return { key, running, plan, made: { files: [...files.values()], outputs: [...new Set(outputs)] }, helpers: helpers.reverse(), problems: problems.slice(-5), ...(pullRequest ? { pullRequest } : {}), ...(review ? { review } : {}) }
}

/** A tool's output as text, to look for links in: a string, or the text fields of an object. */
function outputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (!output || typeof output !== 'object') return ''
  return ['stdout', 'output', 'text', 'content'].map(key => Reflect.get(output, key)).filter((value): value is string => typeof value === 'string').join('\n')
}

function sentPaths(tool: ToolView): string[] {
  const args = tool.args
  if (!args || typeof args !== 'object') return []
  const paths: unknown = Reflect.get(args, 'paths')
  const path: unknown = Reflect.get(args, 'path')
  if (Array.isArray(paths)) return paths.filter((each): each is string => typeof each === 'string')
  return typeof path === 'string' ? [path] : []
}

function firstLine(text: string): string {
  const line = text.split('\n').find(each => each.trim())?.trim() ?? ''
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}
