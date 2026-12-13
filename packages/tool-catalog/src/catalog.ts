import type { ModelMessage } from '@tnega/session'
import type { ToolDefinition, ToolParameterSchema, ToolSchema } from '@tnega/tools'

/** The model-visible name of the search tool. */
export const TOOL_SEARCH_NAME = 'tool_search'

/**
 * Tool families that stay out of the request until the model loads them:
 * every MCP tool, and the browser, computer and office families, which are
 * large and used in few sessions. A tool's own `metadata.deferred` wins.
 */
export const DEFAULT_DEFERRED_TOOLS: readonly string[] = ['mcp__*', 'browser_*', 'computer_*', 'office_*']

/** Matches a tool name against `name` or `prefix*` patterns. */
export function namePattern(patterns: readonly string[]): (name: string) => boolean {
  const exact = new Set<string>()
  const prefixes: string[] = []
  for (const pattern of patterns) {
    if (pattern.endsWith('*')) prefixes.push(pattern.slice(0, -1))
    else exact.add(pattern)
  }
  return name => exact.has(name) || prefixes.some(prefix => name.startsWith(prefix))
}

/** Whether a tool waits to be loaded: its own `metadata.deferred`, else the patterns. */
export function isDeferredTool(tool: ToolDefinition, matches: (name: string) => boolean): boolean {
  if (tool.schema.name === TOOL_SEARCH_NAME) return false
  const declared = tool.metadata?.deferred
  if (typeof declared === 'boolean') return declared
  return matches(tool.schema.name)
}

/** The first sentence of a description, cut to `limit` characters. */
export function summary(description: string, limit = 90): string {
  const flat = description.replace(/\s+/g, ' ').trim()
  // "e.g." and "i.e." do not end a sentence.
  const sentence = /^(.+?(?<!\b(?:e\.g|i\.e|etc|vs))[.!?。])(?:\s|$)/u.exec(flat)?.[1] ?? flat
  return sentence.length > limit ? `${sentence.slice(0, limit - 1).trimEnd()}…` : sentence
}

/**
 * The catalog the model reads in `tool_search`'s description: one line per
 * deferred tool while the list is short, names grouped by family once it is
 * long, so a server with a hundred tools still costs a few hundred tokens.
 */
export function renderCatalog(tools: readonly ToolSchema[], perToolLimit = 40): string {
  if (!tools.length) return 'No tools are waiting to be loaded right now.'
  const sorted = [...tools].sort((left, right) => left.name.localeCompare(right.name))
  if (sorted.length <= perToolLimit) {
    return sorted.map(tool => `- ${tool.name}: ${summary(tool.description)}`).join('\n')
  }
  const families = new Map<string, string[]>()
  for (const tool of sorted) {
    const family = familyOf(tool.name)
    const names = families.get(family) ?? []
    names.push(tool.name.slice(family.length))
    families.set(family, names)
  }
  return [...families].map(([family, names]) => `- ${family}* (${names.length}): ${names.join(', ')}`).join('\n')
}

/** `mcp__github__create_issue` → `mcp__github__`; `browser_click` → `browser_`. */
function familyOf(name: string): string {
  const parts = name.split('__')
  if (parts[0] === 'mcp' && parts.length >= 3) return `mcp__${parts[1]}__`
  const index = name.indexOf('_')
  return index > 0 ? name.slice(0, index + 1) : ''
}

export function toolSearchDescription(catalog: string): string {
  return [
    'Load tools that are not in your tool list yet. A loaded tool is callable from your next step on, for the rest of this conversation.',
    'Query with "select:name1,name2" to load exact names, or with keywords to search names and descriptions ("+word" requires the word in the name).',
    'Load only what the task needs. Tools you can load:',
    catalog,
  ].join('\n')
}

export function toolSearchParameters(): ToolParameterSchema {
  return {
    type: 'object',
    properties: {
      query: { type: 'string', description: '"select:name1,name2" for exact names, or keywords.' },
      max_results: { type: 'number', description: 'Most tools to load for a keyword query (default 5).' },
    },
    required: ['query'],
  }
}

/** What `tool_search` hands back; `loaded` comes first so it survives any preview. */
export interface ToolSearchOutput {
  loaded: string[]
  tools: Array<{ name: string; description: string; parameters?: Record<string, unknown> }>
  note?: string
}

/**
 * Rank candidates for a query. `select:` takes exact names in order; keywords
 * score name hits over description hits, and `+word` must appear in the name.
 */
export function searchTools(
  query: string,
  candidates: readonly ToolDefinition[],
  maxResults = 5,
): { matches: ToolDefinition[]; missing: string[] } {
  const text = query.trim()
  if (/^select:/iu.test(text)) {
    const names = text.slice('select:'.length).split(',').map(name => name.trim()).filter(Boolean)
    const byName = new Map(candidates.map(tool => [tool.schema.name, tool] as const))
    const matches: ToolDefinition[] = []
    const missing: string[] = []
    for (const name of names) {
      const tool = byName.get(name)
      if (tool && !matches.includes(tool)) matches.push(tool)
      else if (!tool) missing.push(name)
    }
    return { matches, missing }
  }
  const terms = text.toLowerCase().split(/\s+/u).filter(Boolean)
  const required = terms.filter(term => term.startsWith('+') && term.length > 1).map(term => term.slice(1))
  const optional = terms.filter(term => !term.startsWith('+'))
  const scored: Array<{ tool: ToolDefinition; score: number }> = []
  for (const tool of candidates) {
    const name = tool.schema.name.toLowerCase()
    const words = name.split(/_+/u)
    const description = tool.schema.description.toLowerCase()
    if (!required.every(term => name.includes(term))) continue
    let score = required.length * 10
    for (const term of optional) {
      if (name === term) score += 20
      else if (words.includes(term)) score += 10
      else if (name.includes(term)) score += 5
      else if (description.includes(term)) score += 2
    }
    if (score > 0) scored.push({ tool, score })
  }
  scored.sort((left, right) => right.score - left.score || left.tool.schema.name.localeCompare(right.tool.schema.name))
  return { matches: scored.slice(0, Math.max(1, maxResults)).map(entry => entry.tool), missing: [] }
}

/**
 * The deferred tools this conversation has loaded, in the order it loaded
 * them: every tool a successful `tool_search` returned, and any deferred tool
 * the model called directly. Read from the request's own messages, so it is
 * as durable as the history, and a compaction that drops those messages drops
 * the loads with them.
 */
export function loadedToolNames(messages: readonly ModelMessage[], isDeferred: (name: string) => boolean): string[] {
  const loaded: string[] = []
  const add = (name: string): void => { if (!loaded.includes(name)) loaded.push(name) }
  const searches = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const call of message.tool_calls ?? []) {
        if (call.name === TOOL_SEARCH_NAME) searches.add(call.id)
        else if (isDeferred(call.name)) add(call.name)
      }
    } else if (message.role === 'tool' && message.tool_call_id && searches.has(message.tool_call_id) && message.toolOk !== false) {
      for (const name of parseLoaded(message.content)) add(name)
    }
  }
  return loaded
}

function parseLoaded(content: string): string[] {
  const match = /"loaded"\s*:\s*(\[[^\]]*\])/u.exec(content)
  if (!match) return []
  try {
    const value: unknown = JSON.parse(match[1]!)
    return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []
  } catch {
    return []
  }
}

/** The notice that tells the model its tools changed since it last looked. */
export function renderChangeNotice(added: readonly string[], removed: readonly string[]): string {
  const lines = ['[Tools changed]']
  if (added.length) lines.push(`New tools: ${added.join(', ')}. Any that is not in your tool list loads with ${TOOL_SEARCH_NAME}.`)
  if (removed.length) lines.push(`No longer available, calls to them will fail: ${removed.join(', ')}.`)
  return lines.join('\n')
}
