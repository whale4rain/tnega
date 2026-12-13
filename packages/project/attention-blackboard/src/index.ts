import { randomUUID } from 'node:crypto'
import type { BlackboardService, FactRecord } from '@tnega/blackboard'
import {
  AttentionError,
  AttentionService,
  type DecisionAsk,
  type DecisionOption,
  type UserDecision,
} from '@tnega/attention'
import type { Context } from '@tnega/core'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toOption(value: unknown): DecisionOption | undefined {
  if (!isRecord(value) || typeof value.label !== 'string' || typeof value.consequence !== 'string') return undefined
  return { label: value.label, consequence: value.consequence }
}

/** A stored `decision` fact, or nothing when it is not one of ours (the kind predates this seam). */
export function toDecision(fact: FactRecord): UserDecision | undefined {
  const data = fact.data
  if (!isRecord(data) || typeof data.askedBy !== 'string' || typeof data.question !== 'string'
    || !Array.isArray(data.options) || typeof data.recommended !== 'number'
    || (data.state !== 'open' && data.state !== 'answered' && data.state !== 'withdrawn')) return undefined
  const options = data.options.map(toOption)
  if (options.some(option => option === undefined)) return undefined
  return {
    id: fact.id,
    askedBy: data.askedBy,
    question: data.question,
    options: options.filter((option): option is DecisionOption => option !== undefined),
    recommended: data.recommended,
    state: data.state,
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : fact.createdAt,
    ...(typeof data.threadId === 'string' ? { threadId: data.threadId } : {}),
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
    ...(typeof data.choice === 'number' ? { choice: data.choice } : {}),
    ...(typeof data.closedAt === 'number' ? { closedAt: data.closedAt } : {}),
  }
}

/** What a fact stores: the decision without its id, which is the fact's id. */
function stored(decision: UserDecision): Omit<UserDecision, 'id'> {
  const { id, ...data } = decision
  void id
  return data
}

/**
 * `ctx.attention` on the Project Blackboard: each decision is a `decision`
 * fact, and closing it is a new version of that fact, so a race between two
 * answers ends with one of them refused rather than both applied.
 */
class AttentionBlackboardService extends AttentionService {
  constructor(ctx: Context, private readonly blackboard: BlackboardService) {
    super(ctx)
  }

  async get(id: string): Promise<UserDecision | undefined> {
    const fact = await this.blackboard.read('decision', id)
    return fact && !fact.deleted ? toDecision(fact) : undefined
  }

  async list(options: { open?: boolean } = {}): Promise<UserDecision[]> {
    const facts = await this.blackboard.list('decision')
    return facts.flatMap(fact => {
      const decision = toDecision(fact)
      return decision && (!options.open || decision.state === 'open') ? [decision] : []
    }).sort((a, b) => a.createdAt - b.createdAt)
  }

  protected async runAsk(input: DecisionAsk): Promise<UserDecision> {
    const decision: UserDecision = { id: randomUUID(), ...input, options: [...input.options], state: 'open', createdAt: Date.now() }
    await this.blackboard.commit({ kind: 'decision', id: decision.id, data: stored(decision), author: input.askedBy, expectedVersion: null })
    return decision
  }

  protected async runClose(id: string, state: 'answered' | 'withdrawn', choice: number | undefined): Promise<UserDecision> {
    const fact = await this.blackboard.read('decision', id)
    const current = fact ? toDecision(fact) : undefined
    if (!fact || !current) throw new AttentionError(`decision not found: ${id}`, 'ATTENTION_NOT_FOUND')
    if (current.state !== 'open') throw new AttentionError('this decision is already closed', 'ATTENTION_CLOSED')
    const closed: UserDecision = { ...current, state, closedAt: Date.now(), ...(choice !== undefined ? { choice } : {}) }
    await this.blackboard.commit({
      kind: 'decision', id, data: stored(closed), author: state === 'answered' ? 'user' : current.askedBy, expectedVersion: fact.version,
    })
    return closed
  }
}

export const attentionBlackboard = {
  name: 'attention-blackboard',
  inject: ['blackboard'],
  apply(ctx: Context): void {
    new AttentionBlackboardService(ctx, ctx.blackboard)
  },
}

export default attentionBlackboard
