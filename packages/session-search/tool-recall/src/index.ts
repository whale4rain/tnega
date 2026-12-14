import type { Context, Plugin } from '@tnega/core'
import { deriveEventMessage, type SessionEvent, type SessionLog } from '@tnega/session'
import { optionalString, record, ToolInputError, type ToolDefinition } from '@tnega/tools'

export const RECALL_TOOL_NAME = 'recall'

/** About 6k tokens a page: enough for a turn, small enough to stay cheap. */
const PAGE_CHARS = 24_000
const MAX_HITS = 20
const SNIPPET_CHARS = 160

export interface ToolRecallConfig {
  /** The Session whose log is read, looked up at call time. */
  resolveSession?: (agentId?: string) => SessionLog | undefined
}

type MessageEvent = Extract<SessionEvent, { type: 'user/message' | 'system/message' | 'assistant/message' | 'tool/result' }>

/** Model-facing tool over the current Session's own compacted history. Read-only. */
export function toolRecall(config: ToolRecallConfig = {}): Plugin {
  return {
    name: 'tool-recall',
    inject: ['tools'],
    apply(ctx: Context): void {
      const resolve = config.resolveSession ?? (() => ctx.get('session', false))
      ctx.tools.register(recallTool(resolve))
    },
  }
}

export function recallTool(resolveSession: (agentId?: string) => SessionLog | undefined): ToolDefinition {
  return {
    schema: {
      name: RECALL_TOOL_NAME,
      description: 'Read back earlier messages of this conversation that compaction removed from your context. Use it when you have lost track of what you did or saw and the summary does not say: a command\'s output, an error, what the user asked, what you answered or changed. To see a file or web page as it is now, read it again with the usual tools instead. The compaction summary\'s index lists earlier turns with their #first-last ranges. Pass ref ("#41", "#41-87") to get those original messages and tool results, or query to find words in the removed messages (every word must appear, case ignored; newest matches first). Long ranges come back in pages; follow the "more" ref.',
      parameters: {
        type: 'object',
        properties: {
          ref: { type: 'string', description: 'One #seq or a #first-last range from the index or a search hit.' },
          query: { type: 'string', minLength: 1, description: 'Words to find in the compacted messages.' },
        },
      },
    },
    metadata: { readOnly: true },
    async execute(input, options) {
      const args = record(input)
      const ref = optionalString(args.ref, 'ref')
      const query = optionalString(args.query, 'query')
      if (!ref && !query) throw new ToolInputError('pass ref (such as "#41-87") or query')
      const session = resolveSession(options.agentId)
      if (!session) throw new Error('this agent has no session to recall from')
      const events = (await session.read()).filter(isMessageEvent)
      if (ref) return readRange(events, parseRef(ref))
      const onSurface = new Set((await session.surfaceEvents()).map(event => event.seq))
      return search(events.filter(event => !onSurface.has(event.seq)), query!)
    },
  }
}

function isMessageEvent(event: SessionEvent): event is MessageEvent {
  return event.type === 'user/message' || event.type === 'system/message'
    || event.type === 'assistant/message' || event.type === 'tool/result'
}

export function parseRef(ref: string): { start: number; end: number } {
  const match = /^\s*#?(\d+)\s*(?:-\s*#?(\d+))?\s*$/.exec(ref)
  if (!match) throw new ToolInputError(`ref must look like "#41" or "#41-87", got ${JSON.stringify(ref)}`)
  const start = Number(match[1])
  const end = Number(match[2] ?? match[1])
  if (end < start) throw new ToolInputError('ref range must run from the lower #seq to the higher one')
  return { start, end }
}

function readRange(events: readonly MessageEvent[], range: { start: number; end: number }): string {
  const selected = events.filter(event => event.seq >= range.start && event.seq <= range.end)
  if (!selected.length) return `No messages in #${range.start}-${range.end}.`
  const parts: string[] = []
  let used = 0
  for (const event of selected) {
    const text = render(event)
    if (!text) continue
    if (parts.length && used + text.length > PAGE_CHARS) {
      parts.push(`[more: recall({ ref: "#${event.seq}-${range.end}" })]`)
      break
    }
    const room = PAGE_CHARS - used
    parts.push(text.length > room ? `${text.slice(0, room)}\n[... ${text.length - room} more characters of #${event.seq} cut]` : text)
    used += Math.min(text.length, room)
  }
  return parts.join('\n\n')
}

function render(event: MessageEvent): string {
  const message = deriveEventMessage(event)
  if (!message) return ''
  if (message.role === 'tool') {
    return `#${event.seq} tool ${message.name ?? ''}${message.toolOk === false ? ' (failed)' : ''}:\n${message.content}`
  }
  const lines = [`#${event.seq} ${message.role}${message.name ? ` (${message.name})` : ''}: ${message.content}`]
  for (const call of message.tool_calls ?? []) lines.push(`  call ${call.name}(${JSON.stringify(call.arguments ?? {})})`)
  return lines.join('\n')
}

function search(events: readonly MessageEvent[], query: string): string {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) throw new ToolInputError('query must contain a word')
  const hits: string[] = []
  let more = false
  // Newest first: the work just compacted away is the likeliest to matter.
  for (const event of [...events].reverse()) {
    const text = render(event)
    const lower = text.toLowerCase()
    if (!words.every(word => lower.includes(word))) continue
    const at = Math.max(0, lower.indexOf(words[0]!) - SNIPPET_CHARS / 2)
    const snippet = text.slice(at, at + SNIPPET_CHARS).replace(/\s+/g, ' ').trim()
    const role = /^#\d+ (\S+)/.exec(text)?.[1] ?? event.type
    if (hits.length >= MAX_HITS) {
      more = true
      break
    }
    hits.push(`#${event.seq} ${role}: ${at > 0 ? '…' : ''}${snippet}`)
  }
  if (!hits.length) return `No compacted message matches ${JSON.stringify(query)}.`
  const cut = more ? `\n\nShowing the ${MAX_HITS} newest matches; older ones exist. Add words to narrow the query.` : ''
  return `${hits.join('\n')}${cut}\n\nRead one with recall({ ref: "#seq" }).`
}

export const name = '@tnega/tool-recall'
