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
 * Whether a failed model request is worth sending again as it was: the
 * connection broke, the stream ended before the provider finished, the
 * provider was busy (408 / 425 / 429 / 5xx), or the request timed out.
 * A refusal (400, 401, 403, 404, 422) or a context overflow is not.
 */
export function isTransientRequestError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  if ('name' in error && error.name === 'AbortError') return false
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined
  if (status !== undefined) return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500
  const message = error instanceof Error ? error.message : ''
  // The agent's own wrapper for a stream that finished with `error`.
  return /^LLM stream finished with error$/u.test(message)
}

/**
 * Send a step's model request again when it failed for a passing reason,
 * after the adapter's own retries (which only cover a request that never
 * produced output). A stream that breaks halfway is the case this exists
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
