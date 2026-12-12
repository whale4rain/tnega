import type { AgentCompactionSpan, AgentContextBudget, LLMAdapter } from '@tnega/agent'
import type { ModelMessage } from '@tnega/session'
import { buildCompactionIndex, indexSection, splitIndex } from './compaction-index.js'
import { buildCompactionPrompt, buildSharedCompactionPrompt, serializeMessages, SUMMARIZATION_SYSTEM_PROMPT, truncateSummaryText } from './compaction-prompt.js'

/** How a compaction summary is marked in the model's context. */
export const SUMMARY_PREFIX = '[compressed conversation]\n'

const NEAR_END_SYSTEM_PROMPT = 'You check on an AI coding agent that is running out of context. Read the end of its conversation and decide whether it is about to give the user its final answer: its work is done or one or two small steps remain (a last check, the summary). Reply with exactly YES or NO.'

/**
 * Automatic compaction for long sessions. Past 75% of the window the agent
 * compacts, unless the run is about to finish (judged once per run by the
 * model itself from the end of the conversation), in which case it keeps
 * its full context up to 90%. Compaction keeps the newest 16% verbatim and
 * replaces the rest with a structured summary written by the same model.
 */
export function autoContextBudget(options: {
  /** The session's model, for the summary and the near-end check. */
  llm: () => LLMAdapter
  contextWindow?: number
}): AgentContextBudget {
  return {
    ...(options.contextWindow !== undefined ? { limit: options.contextWindow } : {}),
    summarize: async (messages, _usage, span) => {
      const { conversation, previousSummary } = splitSummary(messages)
      // The model updates only the narrative; the index is rebuilt from the
      // log below, carrying the earlier index forward.
      const previous = previousSummary === undefined ? undefined : splitIndex(previousSummary)
      const summary = (span.request ? await sharedSummary(options.llm(), messages, span.request, previous !== undefined, span.signal) : undefined)
        ?? await standaloneSummary(options.llm(), conversation, previous?.narrative, span.signal)
      const index = buildCompactionIndex(span.events, previous?.index)
      return [{ role: 'system', content: `${SUMMARY_PREFIX}${summary}${indexSection(index)}` }]
    },
    nearEnd: async messages => {
      const { conversation } = splitSummary(messages)
      const recent = truncateSummaryText(serializeMessages(conversation.slice(-8)), 6_000)
      const completion = await options.llm().complete([
        { role: 'system', content: NEAR_END_SYSTEM_PROMPT },
        { role: 'user', content: `<conversation-end>\n${recent}\n</conversation-end>\n\nIs the agent about to give its final answer? YES or NO.` },
      ], [], {})
      return /^\W*yes\b/i.test(completion.content ?? '')
    },
  }
}

/**
 * The conversation to summarize, without the system prompt, and the summary
 * a previous compaction left (so the new one updates it instead of
 * summarizing a summary).
 */
export function splitSummary(messages: readonly ModelMessage[]): { conversation: ModelMessage[]; previousSummary?: string } {
  let previousSummary: string | undefined
  const conversation: ModelMessage[] = []
  messages.forEach((message, index) => {
    if (message.role === 'system' && message.content.startsWith(SUMMARY_PREFIX)) {
      previousSummary = message.content.slice(SUMMARY_PREFIX.length)
    } else if (!(index === 0 && message.role === 'system')) {
      conversation.push(message)
    }
  })
  return { conversation, ...(previousSummary ? { previousSummary } : {}) }
}

/**
 * The summary as one more turn of the agent's own conversation: the same
 * messages its last request began with, the same tools and route, so the provider serves the conversation from
 * its prompt cache. Undefined when the model answers with anything but a
 * summary (a tool call, nothing), so the standalone prompt can take over.
 */
async function sharedSummary(
  llm: LLMAdapter,
  messages: readonly ModelMessage[],
  request: NonNullable<AgentCompactionSpan['request']>,
  hasPrevious: boolean,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    const completion = await llm.complete(
      // A trailing system message, not a user one: a new user turn makes
      // OpenAI-style routes drop earlier reasoning, which changes the prefix.
      [...messages, { role: 'system', content: buildSharedCompactionPrompt(hasPrevious) }],
      request.tools,
      { ...request.options, ...(signal ? { signal } : {}) },
    )
    if (completion.toolCalls?.length) return undefined
    return completion.content?.trim() || undefined
  } catch {
    return undefined
  }
}

/** The summary from a fresh request that carries the conversation as text. */
async function standaloneSummary(
  llm: LLMAdapter,
  conversation: readonly ModelMessage[],
  previous: string | undefined,
  signal: AbortSignal | undefined,
): Promise<string> {
  signal?.throwIfAborted()
  const completion = await llm.complete([
    { role: 'system', content: SUMMARIZATION_SYSTEM_PROMPT },
    { role: 'user', content: buildCompactionPrompt(conversation, previous) },
  ], [], signal ? { signal } : {})
  const summary = completion.content?.trim()
  if (!summary) throw new Error('compaction returned no summary')
  return summary
}
