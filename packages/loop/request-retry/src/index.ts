import type { Context } from '@tnega/core'
import type { AgentRequestErrorEvent, AgentRequestRetryDecision } from '@tnega/agent'

export interface RequestRetryConfig {
  /** Retries of one step's request after a transient failure (default 3). */
  maxRetries?: number
  /** First delay; each retry doubles it (default 1000 ms). */
  baseDelayMs?: number
  /** Longest single delay (default 15 s). */
  maxDelayMs?: number
}

/**
 * Whether a failed model request is worth redoing as a whole step: the
 * response broke off after it had started streaming (the adapter marks that
 * `partial` and does not retry it itself, since output was already out), or
 * the provider ended it with an error finish such as DeepSeek's
 * `insufficient_system_resource`. Failures before any output were already
 * retried by the adapter, and refusals or a context overflow are not passing.
 */
export function isTransientRequestError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('name' in error && error.name === 'AbortError') return false
  if ('partial' in error && error.partial === true) return true
  // The agent's own wrapper for a stream that finished with `error`.
  return error instanceof Error && error.message === 'LLM stream finished with error'
}

/**
 * Send a step's model request again when it failed for a passing reason
 * the adapter's own retries do not cover (they stop once output started). A stream that breaks halfway is the case this exists
 * for: nothing of the broken attempt is committed to the conversation, so
 * the retried step answers from the same history and the turn goes on
 * instead of ending in an error. Other listeners decide first: a decision
 * already made (overflow compaction) wins.
 */
export const requestRetry = {
  name: 'request-retry',
  apply(ctx: Context, config: RequestRetryConfig = {}) {
    const maxRetries = config.maxRetries ?? 3
    const baseDelayMs = config.baseDelayMs ?? 1_000
    const maxDelayMs = config.maxDelayMs ?? 15_000
    ctx.on('agent/request-error', async (event: AgentRequestErrorEvent, next: () => Promise<AgentRequestRetryDecision>): Promise<AgentRequestRetryDecision> => {
      const decided = await next()
      if (decided) return decided
      if (event.signal?.aborted || event.attempt > maxRetries || !isTransientRequestError(event.error)) return undefined
      return { kind: 'retry', delayMs: Math.min(maxDelayMs, baseDelayMs * 2 ** (event.attempt - 1)) }
    })
  },
}

export const name = '@tnega/request-retry'
