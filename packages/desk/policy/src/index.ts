import { createHash } from 'node:crypto'
import type { AcceptMode, PolicyBody, PolicyRule, Signal, SourcePolicy, Strength } from '@tnega/desk'

/**
 * The Desk's Policy in plain code: the Gate, the version hash and the
 * validation of a saved body. No model and no I/O, so every rule is a test.
 */

export const DEFAULT_POLICY: PolicyBody = { acceptMode: 'observe', rules: [], sources: {} }

/** The Gate's answer: a strength, or why the Signal is not admitted. */
export type GateResult =
  | { admitted: true; strength: Strength; reason: string }
  | { admitted: false; reason: string }

/**
 * Who may start work (dsh-superagent 002, Strength table):
 *
 * - an allowed person who addresses tnega is an explicit request;
 * - a bot on the Source's bot list that addresses tnega is an inferred
 *   candidate, never explicit, and is not admitted while the accept mode is `off`;
 * - every other bot, an unlisted person, and a message that does not address
 *   tnega are not admitted.
 *
 * A person's follow-up on a Topic a Work follows never reaches the Gate: it
 * belongs to that Work.
 */
export function gate(signal: Pick<Signal, 'actor' | 'addressed' | 'sourceId'>, policy: PolicyBody): GateResult {
  const part = policy.sources[signal.sourceId] ?? { allowed: [], bots: [] }
  if (!signal.addressed) return { admitted: false, reason: 'not_addressed' }
  if (signal.actor.bot) {
    if (!part.bots.includes(signal.actor.id)) return { admitted: false, reason: 'bot_not_listed' }
    if (policy.acceptMode === 'off') return { admitted: false, reason: 'accept_mode_off' }
    return { admitted: true, strength: 'inferred', reason: 'listed_bot' }
  }
  if (!part.allowed.includes(signal.actor.id)) return { admitted: false, reason: 'not_allowed' }
  return { admitted: true, strength: 'explicit', reason: 'allowed_person' }
}

/** Whether an inferred candidate may be accepted as work, or only recorded as a Forecast. */
export function acceptsInferred(mode: AcceptMode): boolean {
  return mode === 'act'
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stable(entry)]))
  }
  return value
}

/** The hash of rules, accept mode and Source parts; every Mandate records the version it relied on. */
export function policyHash(body: PolicyBody): string {
  return createHash('sha256').update(JSON.stringify(stable(body))).digest('hex').slice(0, 16)
}

function strings(value: unknown, what: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !entry.trim())) {
    throw new TypeError(`${what} must be a list of non-empty strings`)
  }
  return [...new Set(value.map(entry => String(entry).trim()))]
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${what} must be an object`)
  return Object.fromEntries(Object.entries(value))
}

/** Checks a body someone wants to save and returns it in its normal form. */
export function normalizePolicy(value: unknown): PolicyBody {
  const input = record(value, 'policy')
  const mode = input.acceptMode ?? 'observe'
  if (mode !== 'off' && mode !== 'observe' && mode !== 'act') throw new TypeError('acceptMode must be off, observe or act')
  const rulesInput = input.rules ?? []
  if (!Array.isArray(rulesInput)) throw new TypeError('rules must be a list')
  const rules: PolicyRule[] = rulesInput.map((entry, index) => {
    const rule = record(entry, `rule ${index + 1}`)
    if (typeof rule.id !== 'string' || !rule.id.trim()) throw new TypeError(`rule ${index + 1} needs an id`)
    if (typeof rule.text !== 'string' || !rule.text.trim()) throw new TypeError(`rule ${rule.id} needs text`)
    return { id: rule.id.trim(), text: rule.text.trim(), enabled: rule.enabled !== false }
  })
  if (new Set(rules.map(rule => rule.id)).size !== rules.length) throw new TypeError('rule ids must be unique')
  const sources: Record<string, SourcePolicy> = {}
  for (const [id, part] of Object.entries(record(input.sources ?? {}, 'sources'))) {
    const entry = record(part, `source ${id}`)
    sources[id] = { allowed: strings(entry.allowed, `${id}.allowed`), bots: strings(entry.bots, `${id}.bots`) }
  }
  return { acceptMode: mode, rules, sources }
}

export const name = '@tnega/desk-policy'
