import type { ModelAttachment, ModelMessage } from '@tnega/session'
import { OpenAICompatibleError } from './errors.js'
import { supportsVision } from './models.js'

export const DEFAULT_OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1'
export const DEFAULT_LLM_TIMEOUT_MS = 120_000
export const DEFAULT_LLM_MAX_RETRIES = 2
export const DEFAULT_LLM_RETRY_DELAY_MS = 500

export function combineSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

/**
 * Fold a caller's per-request overrides into the adapter's configured defaults.
 * The output cap and skipping reasoning are legitimately per call — a structured
 * side request may need a budget unrelated to the conversation's — while the
 * rest of the route (base URL, credentials, retries) stays owned by the
 * adapter's configuration.
 */
export function withCallOverrides<T extends { maxTokens?: number; reasoning?: 'off'; maxToolImages?: number }>(
  config: T,
  options: { maxTokens?: number; reasoning?: 'off'; maxToolImages?: number },
): T {
  if (options.maxTokens === undefined && options.reasoning === undefined && options.maxToolImages === undefined) return config
  return {
    ...config,
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
    ...(options.maxToolImages !== undefined ? { maxToolImages: options.maxToolImages } : {}),
  }
}

/** DeepSeek's own API, which documents `thinking: { type: 'disabled' }`. */
export function isDeepSeekApi(baseUrl: string | undefined): boolean {
  try {
    const host = new URL(baseUrl ?? '').hostname
    return host === 'deepseek.com' || host.endsWith('.deepseek.com')
  } catch { return false }
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

/**
 * A Responses endpoint that keeps nothing: DeepSeek documents its Responses API
 * as stateless ("responses and conversations are not stored on the server"),
 * and answers `store: true` with `store: false`. `store`,
 * `previous_response_id` and `conversation` can never be honoured there, so
 * they are not sent at all — the caller replays the conversation instead.
 */
export function statelessResponses(baseUrl: string | undefined): boolean {
  return isDeepSeekApi(baseUrl)
}

export function isExternalAbort(
  error: unknown,
  signal: AbortSignal | undefined,
): boolean {
  return Boolean(signal?.aborted && isAbortLike(error))
}

export function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  return name === 'AbortError' || name === 'TimeoutError'
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function normalizeBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl ?? DEFAULT_OPENCODE_GO_BASE_URL).replace(/\/+$/, '')
}

export function stringifyArguments(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? '{}'
  } catch {
    return '{}'
  }
}

/**
 * Tool-call arguments as the model wrote them. Text that is not valid JSON
 * gets {@link repairJson} first; what still does not parse comes back as the
 * raw string, so the registry can tell the model exactly what was wrong.
 */
export function parseArguments(raw: string): unknown {
  const text = raw.trim()
  if (!text) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    const repaired = repairJson(text)
    if (repaired !== undefined) {
      try {
        return JSON.parse(repaired) as unknown
      } catch {
        // fall through to the raw text
      }
    }
    return raw
  }
}

/**
 * Fix the slips models make in JSON without guessing at content: a Markdown
 * code fence around it, raw newlines or tabs inside strings, a comma before a
 * closing bracket, and stray closing brackets after the value. Every repair
 * keeps each character of every key and value. A value that was cut short
 * is not completed, because closing it would invent where it ended (a file
 * written from half its content). Returns undefined when nothing applied.
 */
export function repairJson(input: string): string | undefined {
  let text = input.trim()
  const fence = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/u.exec(text)
  if (fence) text = fence[1]!.trim()
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined
  let out = ''
  let inString = false
  let escaped = false
  let depth = 0
  let end = -1
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inString) {
      if (escaped) { escaped = false; out += char; continue }
      if (char === '\\') { escaped = true; out += char; continue }
      if (char === '"') { inString = false; out += char; continue }
      if (char === '\n') { out += '\\n'; continue }
      if (char === '\r') { out += '\\r'; continue }
      if (char === '\t') { out += '\\t'; continue }
      const code = char.charCodeAt(0)
      if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, '0')}`; continue }
      out += char
      continue
    }
    if (char === '"') { inString = true; out += char; continue }
    if (char === '{' || char === '[') { depth += 1; out += char; continue }
    if (char === '}' || char === ']') {
      // A comma right before a closing bracket.
      out = out.replace(/,\s*$/u, '')
      depth -= 1
      out += char
      if (depth === 0) { end = index; break }
      continue
    }
    out += char
  }
  if (end < 0) return undefined
  // After the value, only stray closing brackets and whitespace may be dropped.
  if (!/^[\s}\]]*$/u.test(text.slice(end + 1))) return undefined
  return out === input ? undefined : out
}

export async function assertOk(
  response: Response,
  redact?: string,
): Promise<void> {
  if (response.ok) return
  let detail: string | undefined
  try {
    const text = await response.text()
    if (text.trim()) {
      const preview = text.slice(0, 2000)
      detail = redact && preview.includes(redact)
        ? preview.replaceAll(redact, '[redacted]')
        : preview
    }
  } catch {
    detail = undefined
  }
  throw new OpenAICompatibleError(
    response.status,
    `LLM request failed with status ${response.status}`,
    detail,
  )
}

export async function parseJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new OpenAICompatibleError(
      response.status,
      'LLM response was not valid JSON',
    )
  }
}

/** Default number of most recent images a request carries. */
export const DEFAULT_MAX_IMAGES = 8

/**
 * The image's base64 bytes. An image without them (its Session keeps the bytes
 * in a blob store the log was not opened through) is an error, never an empty
 * image sent to a provider.
 */
export function imageData(attachment: ModelAttachment): string {
  if (!attachment.data) throw new Error(`image ${attachment.name ?? attachment.mediaType} has no bytes`)
  return attachment.data
}

export function imageDataUrl(attachment: ModelAttachment): string {
  return `data:${attachment.mediaType};base64,${imageData(attachment)}`
}

/**
 * Wire policy for images: keep the newest `maxImages` (none for a text-only
 * model) and replace the rest with a short note in the message text. Images
 * in tool results also count against `maxToolImages` when it is set, so a
 * tool that takes many screenshots can keep few without dropping the images a
 * person sent. This shapes the request only; the Session keeps every attachment.
 */
export function prepareImages(
  messages: readonly ModelMessage[],
  config: { model?: string; vision?: boolean; maxImages?: number; maxToolImages?: number },
): ModelMessage[] {
  if (!messages.some(message => message.attachments?.length)) return [...messages]
  const vision = config.vision ?? supportsVision(config.model ?? '')
  let budget = vision ? Math.max(0, config.maxImages ?? DEFAULT_MAX_IMAGES) : 0
  let toolBudget = config.maxToolImages === undefined ? Number.POSITIVE_INFINITY : Math.max(0, config.maxToolImages)
  const result = [...messages]
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const message = result[index]!
    const attachments = message.attachments
    if (!attachments?.length) continue
    const fromTool = message.role === 'tool'
    const room = fromTool ? Math.min(budget, toolBudget) : budget
    const kept = room > 0 ? attachments.slice(-room) : []
    budget -= kept.length
    if (fromTool) toolBudget -= kept.length
    const omitted = attachments.length - kept.length
    if (!omitted) continue
    const reason = !vision
      ? 'this model does not accept images'
      : fromTool && budget > 0
        ? 'older tool images are dropped to bound context'
        : 'older images are dropped to bound context'
    const note = `[${omitted} image${omitted === 1 ? '' : 's'} omitted: ${reason}]`
    const next: ModelMessage = { ...message, content: message.content ? `${message.content}
${note}` : note }
    if (kept.length) next.attachments = kept
    else delete next.attachments
    result[index] = next
  }
  return result
}
