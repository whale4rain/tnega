import { USER_ADDRESS, agentAddress } from '@tnega/box'
import { Service, type Context } from '@tnega/core'

declare module '@tnega/core' {
  interface ServiceMap {
    attention: AttentionService
  }
}

export type AttentionErrorCode = 'ATTENTION_INVALID' | 'ATTENTION_NOT_FOUND' | 'ATTENTION_CLOSED'

export class AttentionError extends Error {
  override name = 'AttentionError'

  constructor(message: string, readonly code: AttentionErrorCode, options?: ErrorOptions) {
    super(message, options)
  }
}

/** One answer the user can pick, and what happens if they do. */
export interface DecisionOption {
  label: string
  consequence: string
}

export type DecisionState = 'open' | 'answered' | 'withdrawn'

/**
 * Something only the user can decide, put in front of them as a card: one
 * question, two to four options, one recommended. It is the only thing in a
 * Project that asks for the user's attention on its own; results and progress
 * stay in their threads.
 */
export interface UserDecision {
  id: string
  /** The Agent that asked; the user's choice comes back to it as their message. */
  askedBy: string
  /** The thread the question is about, when it is about one. */
  threadId?: string
  question: string
  options: DecisionOption[]
  /** Index into `options`. */
  recommended: number
  /** Why that option is recommended. */
  reason?: string
  state: DecisionState
  /** Index into `options`, once answered (or withdrawn naming the option taken). */
  choice?: number
  createdAt: number
  closedAt?: number
}

export interface DecisionAsk {
  askedBy: string
  threadId?: string
  question: string
  options: readonly DecisionOption[]
  recommended: number
  reason?: string
}

export const MAX_QUESTION_CHARS = 200
export const MAX_LABEL_CHARS = 40
export const MAX_CONSEQUENCE_CHARS = 200

/** Shown after an answer: the user's own words for the choice. */
export function choiceText(decision: Pick<UserDecision, 'question' | 'options'>, choice: number): string {
  return `Chose "${decision.options[choice]?.label ?? ''}" on "${decision.question}"`
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new AttentionError(`${what} must be a non-empty string`, 'ATTENTION_INVALID')
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (trimmed.length > max) throw new AttentionError(`${what} is ${trimmed.length} characters; at most ${max}`, 'ATTENTION_INVALID')
  return trimmed
}

/** Check and tidy an ask; anything the card could not show is refused. */
export function normalizeAsk(input: DecisionAsk): DecisionAsk {
  const askedBy = text(input.askedBy, 'askedBy', 200)
  const question = text(input.question, 'question', MAX_QUESTION_CHARS)
  if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 4) {
    throw new AttentionError('a decision has 2 to 4 options', 'ATTENTION_INVALID')
  }
  const options = input.options.map((option, index) => ({
    label: text(option?.label, `option ${index + 1} label`, MAX_LABEL_CHARS),
    consequence: text(option?.consequence, `option ${index + 1} consequence`, MAX_CONSEQUENCE_CHARS),
  }))
  if (!Number.isInteger(input.recommended) || input.recommended < 0 || input.recommended >= options.length) {
    throw new AttentionError('recommended must be the index of one option', 'ATTENTION_INVALID')
  }
  return {
    askedBy, question, options, recommended: input.recommended,
    ...(input.threadId ? { threadId: text(input.threadId, 'threadId', 200) } : {}),
    ...(input.reason?.trim() ? { reason: text(input.reason, 'reason', MAX_CONSEQUENCE_CHARS) } : {}),
  }
}

/** Read-only notifications after a decision is stored. */
export interface DecisionEvent {
  decision: UserDecision
}

/**
 * The Service Definition of a Project's attention: `ctx.attention`, the queue
 * of decisions waiting on the user.
 *
 * Contract:
 *
 * - **Only a decision asks.** Agents put a question to the user through
 *   `ask`; it shows as a card until answered or withdrawn.
 * - **The answer is the user's message.** `answer` closes the card and sends
 *   the choice to the asking Agent through the Box as a message from the user,
 *   so it starts that Agent's turn with the user's authority, exactly as if
 *   they had typed it. A withdrawn card sends nothing.
 * - **Closed stays closed.** A decision is answered or withdrawn once.
 * - **Events belong here**: `attention/asked` and `attention/answered` are
 *   sent by the template methods, so every Provider takes part.
 *
 * Providers subclass {@link AttentionService} and implement the `run*` methods.
 */
export abstract class AttentionService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'attention')
  }

  async ask(input: DecisionAsk): Promise<UserDecision> {
    const decision = await this.runAsk(normalizeAsk(input))
    await this.notify('attention/asked', decision)
    return decision
  }

  /** The user picked an option: close the card and tell the Agent that asked. */
  async answer(id: string, choice: number): Promise<UserDecision> {
    const current = await this.get(id)
    if (!current) throw new AttentionError(`decision not found: ${id}`, 'ATTENTION_NOT_FOUND')
    if (current.state !== 'open') throw new AttentionError('this decision is already closed', 'ATTENTION_CLOSED')
    if (!Number.isInteger(choice) || choice < 0 || choice >= current.options.length) {
      throw new AttentionError('choice must be the index of one option', 'ATTENTION_INVALID')
    }
    const decision = await this.runClose(id, 'answered', choice)
    const box = this.ctx.get('box', false)
    await box?.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(decision.askedBy)],
      placement: { kind: 'main' },
      kind: 'user-message',
      text: choiceText(decision, choice),
      // One choice is one message, however often the answer is retried.
      messageId: `decision-${decision.id}`,
    })
    await this.notify('attention/answered', decision)
    return decision
  }

  /** The asking Agent closes its own card: the user answered in words, or it no longer matters. */
  async withdraw(id: string, askedBy: string, choice?: number): Promise<UserDecision> {
    const current = await this.get(id)
    if (!current) throw new AttentionError(`decision not found: ${id}`, 'ATTENTION_NOT_FOUND')
    if (current.askedBy !== askedBy) throw new AttentionError('only the Agent that asked can close this decision', 'ATTENTION_INVALID')
    if (current.state !== 'open') return current
    if (choice !== undefined && (!Number.isInteger(choice) || choice < 0 || choice >= current.options.length)) {
      throw new AttentionError('choice must be the index of one option', 'ATTENTION_INVALID')
    }
    const decision = await this.runClose(id, 'withdrawn', choice)
    await this.notify('attention/answered', decision)
    return decision
  }

  abstract get(id: string): Promise<UserDecision | undefined>

  /** Decisions, oldest first; `open` keeps only those still waiting. */
  abstract list(options?: { open?: boolean }): Promise<UserDecision[]>

  protected abstract runAsk(input: DecisionAsk): Promise<UserDecision>

  protected abstract runClose(id: string, state: 'answered' | 'withdrawn', choice: number | undefined): Promise<UserDecision>

  private async notify(name: 'attention/asked' | 'attention/answered', decision: UserDecision): Promise<void> {
    const event: DecisionEvent = { decision }
    try {
      await this.ctx.parallel(name, event)
    } catch {
      // Read-only observers cannot undo a stored decision.
    }
  }
}

export default AttentionService
