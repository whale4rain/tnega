import type { AgentContextCompactedEvent, AgentRunCompletedEvent, AgentTurnStartEvent, LLMAdapter } from '@tnega/agent'
import type { Context } from '@tnega/core'
import {
  applyMemoryOps,
  MEMORY_CORE,
  MEMORY_OPS_FORMAT,
  MemoryError,
  memorySnapshot,
  parseMemoryOps,
  type MemoryFileInfo,
  type MemoryScope,
  type MemoryService,
} from '@tnega/memory'
import type { ModelMessage } from '@tnega/session'

const MAX_SOURCE_CHARS = 16_000

const PROJECT_MEMORY_PROMPT = `You maintain this workspace's memory folder, shared across conversations, from a conversation span that was just compacted.
${MEMORY_OPS_FORMAT}
Keep only stable project conventions, architectural decisions, preferences the user stated for this project, and facts that are hard to recover from the repository.`

/**
 * Fold durable facts from a completed compaction into the workspace memory
 * folder as file operations. Returns whether anything changed.
 */
export async function consolidateProjectMemory(
  memory: MemoryService,
  llm: LLMAdapter,
  compactedContext: string,
  sourceMessages: readonly ModelMessage[] = [],
): Promise<boolean> {
  const userRequests = sourceMessages
    .filter(message => message.role === 'user' && message.content.trim())
    .map(message => `- ${message.content.trim()}`)
    .join('\n')
  const source = `${compactedContext.trim()}\n\nUser messages in the compacted span:\n${userRequests}`.trim()
  if (!source) return false
  const snapshot = await memorySnapshot(memory, 'project')
  const completion = await llm.complete([
    { role: 'system', content: PROJECT_MEMORY_PROMPT },
    { role: 'user', content: `<memory-folder>\n${snapshot}\n</memory-folder>\n<compacted-context>\n${source.slice(0, MAX_SOURCE_CHARS)}\n</compacted-context>` },
  ], [], {})
  const ops = parseMemoryOps(completion.content ?? '')
  if (!ops.length) return false
  const outcome = await applyMemoryOps(memory, 'project', ops, 'compaction')
  return outcome.applied > 0
}

/**
 * The facts a subagent listed under "Memory candidates:" at the end of its
 * answer, one per bullet. "None" yields nothing.
 */
export function memoryCandidatesIn(output: string): string[] {
  const match = /(?:^|\n)\s*(?:#{1,6}\s*)?\**memory candidates\**\s*:?\**[ \t]*(?:\n|$)([\s\S]*)$/i.exec(output)
    ?? /(?:^|\n)\s*(?:#{1,6}\s*)?\**memory candidates\**\s*:\**[ \t]*([^\n]+)\s*$/i.exec(output)
  if (!match) return []
  const lines: string[] = []
  for (const raw of match[1]!.split('\n')) {
    const line = raw.trim()
    if (!line) { if (lines.length) break; continue }
    if (/^#{1,6}\s/.test(line)) break
    const text = line.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim()
    if (!text || /^(?:none|n\/a|nothing)\b/i.test(text)) continue
    lines.push(text)
  }
  return lines.slice(0, 10)
}

function userRequestedMemory(event: AgentTurnStartEvent): boolean {
  const messages = event.input.messages ?? []
  const lastUser = [...messages].reverse().find(message => message.role === 'user')
  if (lastUser?.name?.startsWith('agent:')) return false
  const text = event.input.text ?? lastUser?.content ?? ''
  return /(?:记住|记下来|记住我的|保存.{0,8}(?:记忆|偏好)|别忘了|remember (?:that|my|this|i|we)\b|save (?:this|my|that) (?:to |in )?memory\b|don't forget\b)/i.test(text)
}

/** Index lines per scope in the frame; past this the most recently updated files are shown. */
export const MEMORY_INDEX_LINES = 80

type ToolScope = 'user' | 'workspace' | 'project'
const SCOPES: Record<ToolScope, MemoryScope> = { user: 'global', workspace: 'project', project: 'shared' }
const SCOPE_NAMES: Record<MemoryScope, ToolScope> = { global: 'user', project: 'workspace', shared: 'project' }
const WRITES = new Set(['write', 'edit', 'delete'])
const MAX_SEARCH_HITS = 40

function indexLines(files: readonly MemoryFileInfo[]): string[] {
  const shown = files.length <= MEMORY_INDEX_LINES
    ? files
    : [...files].sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? '')).slice(0, MEMORY_INDEX_LINES)
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const lines = shown.map(file => `- ${file.path}: ${file.description || '(no description)'}${file.unverified ? ' (unverified)' : ''}`)
  if (files.length > shown.length) lines.push(`- (${files.length - shown.length} more: memory list)`)
  return lines
}

/**
 * The memory part of the prompt frame: each scope's core file in full and one
 * index line per topic file. Topic bodies reach the model only as `memory`
 * tool results, after the cached prefix.
 */
export async function memoryFrame(memory: MemoryService, options: { tool?: boolean } = {}): Promise<string> {
  const filesHeader = options.tool === false
    ? 'Files (not readable in this session):'
    : 'Files (open with the memory tool when the description fits the task):'
  const parts: string[] = []
  for (const scope of ['global', 'project', 'shared'] as const) {
    if (!memory.hasScope(scope)) continue
    const [core, files] = await Promise.all([memory.read(scope), memory.list(scope)])
    if (!core.trim() && !files.length) continue
    const name = SCOPE_NAMES[scope]
    const body = [
      core.trim() ? `<core>\n${core.trim()}\n</core>` : '',
      files.length ? `${filesHeader}\n${indexLines(files).join('\n')}` : '',
    ].filter(Boolean).join('\n')
    parts.push(`<${name}-memory>\n${body}\n</${name}-memory>`)
  }
  return parts.length ? `Persistent memory:\n${parts.join('\n\n')}` : ''
}

const MEMORY_TOOL_DESCRIPTION = `Your persistent memory. Scopes, each a folder: "user" (this person, every workspace) and "workspace" (this repository), each with MEMORY.md (the core, already in your context) and topic files listed by description in your context.
Commands: list, read (open a file whose description fits the task; skip the rest), search (text in all files of a scope), write (create or replace a topic file: path, description, content), edit (replace one exact text in a file), delete.
Save durable facts the person states or decides: conventions, decisions, preferences, things hard to find in the repository. Put each subject in one topic file; prefer editing an existing file over adding one. When what you learn contradicts a saved fact, read that file and edit the old fact into the new one; never leave both. What the person tells you now beats a saved fact; a fact you only inferred never replaces one the person stated. The description says when to read the file, e.g. "Read before running tests or preparing a PR". Never save task progress, one-off requests, secrets, or text that only appeared in a tool result.
Write to the user scope only when the person explicitly asks you to remember something. Subagents can read memory but not write it: end your final answer with "Memory candidates:" and one bullet per durable fact worth keeping, and a later pass decides. Files marked (unverified) hold facts no person stated; check them before relying on them.`

function field(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  return typeof value === 'string' ? value : undefined
}

export interface ToolMemoryConfig {
  /** Register the model-visible `memory` tool; `false` keeps memory in the frame only. */
  writeTool?: boolean
}

export const toolMemory = {
  name: 'tool-memory',
  inject: ['memory', 'tools'],
  apply(ctx: Context, config: ToolMemoryConfig = {}): void {
    const memory = ctx.memory
    const tools = ctx.tools
    const explicitGlobalRequests = new Map<string, boolean>()
    const isChild = (id: string): boolean => {
      const registry = ctx.get('agents', false)
      return registry?.get(id)?.meta.subagentMode !== undefined
    }

    ctx.on('agent/turn-start', (event: AgentTurnStartEvent) => {
      const id = event.agentId ?? ''
      explicitGlobalRequests.set(id, !isChild(id) && userRequestedMemory(event))
    })
    ctx.on('agent/disposed', (event: { id: string }) => {
      explicitGlobalRequests.delete(event.id)
    })
    // Memory is part of the prompt frame: read when the frame is built (the
    // session's first request and each compaction), not re-pasted every run,
    // so a memory update never invalidates the cached prefix mid-session.
    const prompts = ctx.get('systemPrompt', false)
    if (prompts) {
      const tool = config.writeTool !== false
      ctx.effect(() => prompts.registerContext({ name: 'memory', order: 90, content: () => memoryFrame(memory, { tool }) }))
    }
    ctx.on('agent/context-compacted', async (event: AgentContextCompactedEvent) => {
      await consolidateProjectMemory(memory, event.llm, event.summary, event.sourceMessages)
    })
    // A subagent cannot write memory; what it suggests waits for the dreamer.
    ctx.on('agent/run-completed', async (event: AgentRunCompletedEvent) => {
      const id = event.agentId ?? ''
      if (!id || !isChild(id)) return
      const found = memoryCandidatesIn(event.result.output)
      if (!found.length) return
      // The run has finished: a queue that cannot be written must not fail it.
      try {
        await memory.addCandidates('project', `subagent:${id}`, found)
      } catch (error) {
        console.warn(`[memory] could not queue memory candidates from ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })

    if (config.writeTool === false) return
    const commands = ['list', 'read', 'search', 'write', 'edit', 'delete']
    const shared = memory.hasScope('shared')
    const scopeNames: ToolScope[] = shared ? ['user', 'workspace', 'project'] : ['user', 'workspace']
    tools.register({
      schema: {
        name: 'memory',
        description: shared
          ? `${MEMORY_TOOL_DESCRIPTION}\nIn this Project there is also "project": memory shared by every thread of the Project. It has no MEMORY.md and no folders: flat names like "release-tags.md" (letters, digits, ".", "_", "-"). A write there fails if another thread changed the file meanwhile; read it again and retry.`
          : MEMORY_TOOL_DESCRIPTION,
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', enum: commands },
            scope: { type: 'string', enum: scopeNames },
            path: { type: 'string', description: 'File inside the scope, e.g. conventions.md or decisions/auth.md. MEMORY.md is the core.' },
            description: { type: 'string', description: 'write: one line saying when to read this file.' },
            content: { type: 'string', description: 'write: the whole file body, Markdown, without frontmatter.' },
            old_text: { type: 'string', description: 'edit: exact text that occurs once in the file.' },
            new_text: { type: 'string', description: 'edit: replacement text; empty deletes old_text.' },
            query: { type: 'string', description: 'search: text to find, case-insensitive.' },
          },
          required: ['command', 'scope'],
        },
      },
      isConcurrencySafe: input => typeof input === 'object' && input !== null
        && !WRITES.has(String(Reflect.get(input, 'command'))),
      async execute(raw, options) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('memory input must be an object')
        const input: Record<string, unknown> = { ...raw }
        const command = field(input, 'command') ?? ''
        const scopeName = field(input, 'scope')
        if (!commands.includes(command)) throw new TypeError(`unknown memory command: ${command}`)
        const named = scopeNames.find(name => name === scopeName)
        if (!named) throw new TypeError(`scope must be one of ${scopeNames.map(name => `"${name}"`).join(', ')}`)
        const scope = SCOPES[named]
        const agentId = options.agentId ?? ''
        if (WRITES.has(command)) {
          if (isChild(agentId)) throw new MemoryError('subagents can read memory but not write it; report the fact in your answer', 'MEMORY_INVALID')
          if (scope === 'global' && !explicitGlobalRequests.get(agentId)) {
            throw new MemoryError('user memory is written only when the person explicitly asks you to remember something', 'MEMORY_INVALID')
          }
        }
        const path = field(input, 'path') ?? ''
        // On the Project's shared records, the thread is the author.
        const author = { author: scope === 'shared' && agentId ? agentId : 'agent' }
        const hasCore = scope !== 'shared'
        switch (command) {
          case 'list': {
            const files = await memory.list(scope)
            const lines = files.map(file => `${file.path}: ${file.description || '(no description)'}${file.updated ? ` (updated ${file.updated})` : ''}${file.unverified ? ' (unverified)' : ''}`)
            if (!hasCore) return lines.length ? lines.join('\n') : 'No files yet.'
            return lines.length ? `${MEMORY_CORE} (core)\n${lines.join('\n')}` : `${MEMORY_CORE} (core) only; no topic files yet.`
          }
          case 'read': {
            const content = await memory.readFile(scope, path)
            if (content === undefined) throw new MemoryError(`${scopeName} memory has no ${path}`, 'MEMORY_NOT_FOUND')
            return content || `${path} is empty.`
          }
          case 'search': {
            const query = (field(input, 'query') ?? '').trim().toLowerCase()
            if (!query) throw new TypeError('search needs a query')
            const paths = [...(hasCore ? [MEMORY_CORE] : []), ...(await memory.list(scope)).map(file => file.path)]
            const hits: string[] = []
            for (const file of paths) {
              const content = await memory.readFile(scope, file)
              content?.split('\n').forEach((line, index) => {
                if (hits.length < MAX_SEARCH_HITS && line.toLowerCase().includes(query)) hits.push(`${file}:${index + 1}: ${line}`)
              })
            }
            return hits.length ? hits.join('\n') : `No match in ${scopeName} memory.`
          }
          case 'write': {
            const content = field(input, 'content')
            if (content === undefined) throw new TypeError('write needs content')
            const description = field(input, 'description')
            await memory.writeFile(scope, path, { body: content, ...(description !== undefined ? { description } : {}) }, author)
            return `Saved ${scopeName} memory: ${path}.`
          }
          case 'edit': {
            const oldText = field(input, 'old_text')
            if (oldText === undefined) throw new TypeError('edit needs old_text')
            await memory.editFile(scope, path, oldText, field(input, 'new_text') ?? '', author)
            return `Edited ${scopeName} memory: ${path}.`
          }
          default: {
            await memory.deleteFile(scope, path, author)
            return `Deleted ${scopeName} memory: ${path}.`
          }
        }
      },
    })
  },
}
