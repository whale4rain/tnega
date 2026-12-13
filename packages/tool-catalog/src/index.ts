import type { Context } from '@tnega/core'
import type { AgentContextCompactedEvent, AgentPreStepEvent, AgentRequestEvent } from '@tnega/agent'
import { optionalNumber, record, stringField, ToolInputError, type ToolDefinition } from '@tnega/tools'
import {
  DEFAULT_DEFERRED_TOOLS,
  TOOL_SEARCH_NAME,
  toolSearchParameters,
  isDeferredTool,
  loadedToolNames,
  namePattern,
  renderCatalog,
  renderChangeNotice,
  searchTools,
  toolSearchDescription,
  type ToolSearchOutput,
} from './catalog.js'

export * from './catalog.js'

/** Author name of the tools-changed notice, so views can fold it. */
export const TOOLS_CHANGED_NAME = 'plugin:tools-changed'

export interface ToolCatalogConfig {
  /** Names (`name`) and families (`prefix*`) that wait to be loaded. Defaults to {@link DEFAULT_DEFERRED_TOOLS}. */
  defer?: readonly string[]
  /** Most tools one keyword search loads (default 5). */
  maxResults?: number
}

/** Per-Agent state. Everything here is rebuilt from the registry at a new request frame. */
interface FrameState {
  /** Catalog text frozen for this frame, so the request prefix does not move. */
  catalog?: string
  /** Tool names the model has been told about: the frame's registry, plus every notice since. */
  known?: Set<string>
  /** Tool names the last request offered. */
  offered?: Set<string>
  /** Registry names when this frame began: a tool registered later is new to it. */
  frameNames?: Set<string>
  /**
   * Every tool this Agent may see as of its last request, offered or not:
   * what the request carried after every other listener narrowed it (a
   * Project thread's own tools, a role's allowlist), plus tools registered
   * since the frame began. `tool_search` searches only these.
   */
  visible?: ToolDefinition[]
}

/**
 * Deferred tool loading. Large, rarely used tool families (MCP servers,
 * browser, computer, office) stay out of the request; `tool_search` carries a
 * short catalog of them and loads the ones the model asks for. When tools
 * come or go mid-session, a notice says so at the end of the conversation
 * instead of rewriting the request's head.
 *
 * Cache rules, in order of the request: the catalog is frozen per request
 * frame (the first request, then each compaction), loaded tools are appended
 * after the frame's own tools in the order they were loaded, and the notice
 * is a message at the tail. Which tools are loaded is read from the request's
 * own messages, so it replays from the Session and resets with compaction.
 */
export const toolCatalog = {
  name: 'tool-catalog',
  inject: ['tools'],
  apply(ctx: Context, config: ToolCatalogConfig = {}) {
    const registry = ctx.tools
    const matches = namePattern(config.defer ?? DEFAULT_DEFERRED_TOOLS)
    const maxResults = config.maxResults ?? 5
    const frames = new Map<string, FrameState>()
    const frame = (agentId: string | undefined): FrameState => {
      const key = agentId ?? ''
      let state = frames.get(key)
      if (!state) frames.set(key, state = {})
      return state
    }
    const deferred = (tool: ToolDefinition): boolean => isDeferredTool(tool, matches)
    const registryNames = (): Set<string> => new Set(registry.list().map(tool => tool.schema.name))
    const restartFrame = (agentId: string | undefined): void => {
      const state = frame(agentId)
      delete state.catalog
      delete state.frameNames
      state.known = registryNames()
    }

    registry.register({
      schema: {
        name: TOOL_SEARCH_NAME,
        description: toolSearchDescription(renderCatalog(registry.list().filter(deferred).map(tool => tool.schema))),
        parameters: toolSearchParameters(),
      },
      // Pure lookup: safe beside any sibling call.
      isConcurrencySafe: () => true,
      metadata: { deferred: false, ptc: false },
      execute(input, options): ToolSearchOutput {
        const fields = record(input)
        const query = stringField(fields.query, 'query')
        if (!query.trim()) throw new ToolInputError('query must not be empty: "select:name1,name2" or keywords')
        const asked = optionalNumber(fields.max_results, 'max_results')
        const limit = asked !== undefined && asked >= 1 ? Math.floor(asked) : maxResults
        const state = frames.get(options.agentId ?? '')
        const offered = state?.offered
        const candidates = (state?.visible ?? registry.list()).filter(tool => tool.schema.name !== TOOL_SEARCH_NAME)
        const { matches: found, missing } = searchTools(query, candidates, limit)
        const ready = found.filter(tool => offered?.has(tool.schema.name) && !deferred(tool))
        const loaded = found.filter(tool => !ready.includes(tool))
        const notes: string[] = []
        if (ready.length) notes.push(`Already in your tool list: ${ready.map(tool => tool.schema.name).join(', ')}.`)
        if (missing.length) notes.push(`No tool named: ${missing.join(', ')}.`)
        if (!found.length && !missing.length) notes.push(`No tool matched "${query}".`)
        return {
          loaded: loaded.map(tool => tool.schema.name),
          tools: loaded.map(tool => ({
            name: tool.schema.name,
            description: tool.schema.description,
            ...(tool.schema.parameters ? { parameters: { ...tool.schema.parameters } } : {}),
          })),
          ...(notes.length ? { note: notes.join(' ') } : {}),
        }
      },
    })

    // Tell the model when tools came or went since it last looked. The notice
    // goes at the tail, never into the system prompt or the tool list, so the
    // cached head of the request stays put. It is a system message: a user
    // message mid-turn would make OpenAI-style adapters drop the turn's
    // earlier reasoning (DeepSeek), which rewrites the prefix, and at a
    // turn's start it would sit right after the person's own message as a
    // second user turn, which strict backends reject.
    ctx.on('agent/pre-step', async (event: AgentPreStepEvent, next: () => unknown) => {
      const state = frame(event.agentId)
      const current = registryNames()
      // An Agent without tool_search (code mode, a role that narrows its
      // tools) could not act on the notice.
      if (state.offered && !state.offered.has(TOOL_SEARCH_NAME)) {
        state.known = current
        return next()
      }
      if (!state.known) {
        state.known = current
        return next()
      }
      const added = [...current].filter(name => !state.known!.has(name))
      const removed = [...state.known].filter(name => !current.has(name))
      if (added.length || removed.length) {
        state.known = current
        event.messages.push({ role: 'system', name: TOOLS_CHANGED_NAME, content: renderChangeNotice(added, removed) })
      }
      return next()
    })

    // Reshape what every later listener produced (a listener that answers
    // without calling `next` would cut the rest of the chain off).
    ctx.on('agent/request', async (_event: AgentRequestEvent, next: () => Promise<AgentRequestEvent>): Promise<AgentRequestEvent> => {
      const request = await next()
      const search = request?.tools.find(tool => tool.schema.name === TOOL_SEARCH_NAME)
      // Someone narrowed the list (code mode offers only run_code): leave it be.
      if (!request || !search) return request
      const state = frame(request.agentId)
      if (state.catalog === undefined || !state.frameNames) {
        state.frameNames = registryNames()
        state.catalog = toolSearchDescription(renderCatalog(request.tools.filter(deferred).map(tool => tool.schema)))
      }
      const frameNames = state.frameNames
      const visible = [
        ...request.tools,
        ...registry.list().filter(tool => !frameNames.has(tool.schema.name)
          && !request.tools.some(offered => offered.schema.name === tool.schema.name)),
      ]
      state.visible = visible
      const searchTool: ToolDefinition = { ...search, schema: { ...search.schema, description: state.catalog } }
      const core = request.tools.filter(tool => !deferred(tool)).map(tool => tool === search ? searchTool : tool)
      const coreNames = new Set(core.map(tool => tool.schema.name))
      const loaded = loadedToolNames(request.messages, name => !coreNames.has(name))
        .map(name => visible.find(tool => tool.schema.name === name))
        .filter((tool): tool is ToolDefinition => tool !== undefined)
      const tools = [...core, ...loaded]
      state.offered = new Set(tools.map(tool => tool.schema.name))
      return { ...request, tools }
    })

    // A new frame rebuilds the catalog from what is registered now.
    ctx.on('agent/context-compacted', (event: AgentContextCompactedEvent) => { restartFrame(event.agentId) })
    // A frame rebuilt because tools changed keeps this one's catalog: the
    // change is told at the tail, so the request's head stays the same.
    ctx.on('agent/frame-built', (event: { agentId?: string; reason?: string }) => {
      if (event.reason !== 'tools') restartFrame(event.agentId)
    })
    ctx.on('agent/disposed', (event: { id: string }) => { frames.delete(event.id) })
  },
}

export const name = '@tnega/tool-catalog'
