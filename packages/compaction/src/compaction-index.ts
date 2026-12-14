import type { SessionEvent } from '@tnega/session'

/** Heading of the index section a compaction summary ends with. */
export const INDEX_HEADING = '## Index of compacted messages'

const INDEX_HINT = 'One line per earlier user turn: its #first-last log range, the request, the tools it ran, and how it ended. Those messages are no longer in your context. When you need to know exactly what happened back then and the summary does not say (a command\'s output, an error, what the user asked, what you answered or changed), call recall with a ref such as #12-40 (or one #seq). To see a file or web page as it is now, read it again with the usual tools instead of recall.'

/** About 1.5k tokens: the index is a map, not a second transcript. */
const MAX_INDEX_CHARS = 6_000
const MAX_LINE_CHARS = 400
const MAX_ARGS_PER_TOOL = 4
const KEY_ARGUMENTS = ['path', 'file_path', 'file', 'command', 'cmd', 'query', 'pattern', 'url', 'action', 'name', 'id'] as const

interface Group {
  first: number
  last: number
  ask?: string
  tools: Map<string, string[]>
  failures: number
  reply?: string
}

/**
 * The index of a compacted span, built from the durable log rather than by
 * the model, so every `#seq` it names is real. Lines carried from an earlier
 * compaction come first; the oldest lines fold down to their range and
 * request when the index outgrows its budget.
 */
export function buildCompactionIndex(events: readonly SessionEvent[], previous?: string): string {
  const lines = previous ? previous.split('\n').filter(line => line.startsWith('#')) : []
  const failed = new Set<string>()
  for (const event of events) {
    if (event.type === 'tool/result' && !event.payload.ok) failed.add(event.payload.toolCallId)
  }
  let group: Group | undefined
  const flush = () => {
    if (group) lines.push(renderGroup(group))
    group = undefined
  }
  for (const event of events) {
    if (event.type === 'checkpoint' || event.type === 'system/message') continue
    if (event.type === 'user/message' && !event.payload.name) {
      flush()
      group = { first: event.seq, last: event.seq, ask: oneLine(event.payload.content, 120), tools: new Map(), failures: 0 }
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message' && event.type !== 'tool/result') continue
    group ??= { first: event.seq, last: event.seq, tools: new Map(), failures: 0 }
    group.first = Math.min(group.first, event.seq)
    group.last = Math.max(group.last, event.seq)
    if (event.type === 'assistant/message') {
      for (const call of event.payload.toolCalls ?? []) {
        const args = group.tools.get(call.name) ?? []
        const key = keyArgument(call.arguments)
        const label = `${key}${failed.has(call.id) ? ' (failed)' : ''}`
        if (label) args.push(label)
        else if (failed.has(call.id)) group.failures += 1
        group.tools.set(call.name, args)
      }
      if (event.payload.content.trim()) group.reply = oneLine(event.payload.content, 100)
    }
  }
  flush()
  return fold(lines)
}

/** Split a summary into the model's narrative and the index it carries. */
export function splitIndex(summary: string): { narrative: string; index?: string } {
  const at = summary.indexOf(`\n${INDEX_HEADING}\n`)
  if (at < 0) return { narrative: summary }
  const index = summary.slice(at + INDEX_HEADING.length + 2)
  return { narrative: summary.slice(0, at).trimEnd(), index }
}

/** The index section appended to a summary, or nothing for an empty index. */
export function indexSection(index: string): string {
  return index ? `\n\n${INDEX_HEADING}\n${INDEX_HINT}\n${index}` : ''
}

function renderGroup(group: Group): string {
  const range = group.first === group.last ? `#${group.first}` : `#${group.first}-${group.last}`
  const parts = [range, group.ask !== undefined ? JSON.stringify(group.ask) : '(continued)']
  const tools = [...group.tools].map(([name, args]) => {
    const shown = args.slice(0, MAX_ARGS_PER_TOOL)
    const more = args.length - shown.length
    return shown.length ? `${name} ${shown.join(', ')}${more > 0 ? ` +${more}` : ''}` : name
  })
  if (tools.length) parts.push(tools.join('; '))
  if (group.failures) parts.push(`${group.failures} failed`)
  if (group.reply) parts.push(`→ ${JSON.stringify(group.reply)}`)
  const line = parts.join(' · ')
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line
}

/** Keep the index inside its budget by folding the oldest lines first. */
function fold(lines: string[]): string {
  const total = () => lines.reduce((sum, line) => sum + line.length + 1, 0)
  for (let index = 0; index < lines.length && total() > MAX_INDEX_CHARS; index += 1) {
    const match = /^(#\d+(?:-\d+)?) · ("(?:[^"\\]|\\.)*"|\(continued\))/.exec(lines[index]!)
    if (match) lines[index] = `${match[1]} · ${match[2]}`
  }
  while (lines.length > 1 && total() > MAX_INDEX_CHARS) {
    const [first, second] = [rangeOf(lines[0]!), rangeOf(lines[1]!)]
    const turns = turnCount(lines[0]!) + turnCount(lines[1]!)
    lines.splice(0, 2, `#${first[0]}-${second[1]} · (${turns} earlier turns)`)
  }
  return lines.join('\n')
}

function rangeOf(line: string): [number, number] {
  const match = /^#(\d+)(?:-(\d+))?/.exec(line)
  const start = Number(match?.[1] ?? 0)
  return [start, Number(match?.[2] ?? start)]
}

function turnCount(line: string): number {
  const match = /\((\d+) earlier turns\)$/.exec(line)
  return match ? Number(match[1]) : 1
}

function keyArgument(input: unknown): string {
  if (typeof input === 'string') return oneLine(input, 60)
  if (!input || typeof input !== 'object' || Array.isArray(input)) return ''
  const record = new Map(Object.entries(input))
  for (const key of KEY_ARGUMENTS) {
    const value = record.get(key)
    if (typeof value === 'string' && value.trim()) return oneLine(value, 60)
  }
  for (const value of record.values()) {
    if (typeof value === 'string' && value.trim()) return oneLine(value, 60)
  }
  return ''
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}
