import { createHash } from 'node:crypto'
import type { AcceptMode, AdmissionRule, Mandate, PolicyBody, PolicyRule, Signal, SignalEvent, SourcePolicy, Strength } from '@tnega/desk'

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
 * An admission row's `topic` names a Topic key or a family of them: `issue/`
 * matches every issue, `check/main` matches `check/main` and `check/main/...`
 * but not `check/main-experimental`, and `issue/1` does not match `issue/12`.
 */
export function topicMatches(pattern: string, key: string): boolean {
  if (pattern.endsWith('/')) return key.startsWith(pattern)
  return key === pattern || key.startsWith(`${pattern}/`)
}

/** Whether one admission row takes a Signal on a Topic with this key. */
export function admits(row: AdmissionRule, signal: Pick<Signal, 'actor' | 'event'>, part: SourcePolicy, topicKey: string | undefined): boolean {
  if (row.event !== undefined && row.event !== signal.event) return false
  if (row.topic !== undefined && !topicMatches(row.topic, topicKey ?? '')) return false
  if (row.from === 'anyone') return true
  if (row.from === 'bots') return signal.actor.bot && part.bots.includes(signal.actor.id)
  return !signal.actor.bot && part.allowed.includes(signal.actor.id)
}

/**
 * Who may start work (dsh-superagent 002, Strength table):
 *
 * - an allowed person who addresses tnega is an explicit request;
 * - a bot on the Source's bot list that addresses tnega is an inferred
 *   candidate, never explicit;
 * - a message a row of the Source's admission table takes (a new issue from
 *   anyone, a failed check on main) is an inferred candidate, addressed or not;
 * - inferred candidates are not admitted while the accept mode is `off`;
 * - everything else is not admitted.
 *
 * A person's follow-up on a Topic a Work follows never reaches the Gate: it
 * belongs to that Work. `topicKey` is the primary Topic's key, for the
 * admission table.
 */
export function gate(signal: Pick<Signal, 'actor' | 'addressed' | 'sourceId' | 'event'>, policy: PolicyBody, topicKey?: string): GateResult {
  const part: SourcePolicy = policy.sources[signal.sourceId] ?? { allowed: [], bots: [] }
  if (signal.addressed && !signal.actor.bot && part.allowed.includes(signal.actor.id)) {
    return { admitted: true, strength: 'explicit', reason: 'allowed_person' }
  }
  const listedBot = signal.addressed !== undefined && signal.actor.bot && part.bots.includes(signal.actor.id)
  const row = (part.admission ?? []).findIndex(entry => admits(entry, signal, part, topicKey))
  if (listedBot || row >= 0) {
    if (policy.acceptMode === 'off') return { admitted: false, reason: 'accept_mode_off' }
    return { admitted: true, strength: 'inferred', reason: listedBot ? 'listed_bot' : `admission_${row + 1}` }
  }
  if (!signal.addressed) return { admitted: false, reason: 'not_addressed' }
  if (signal.actor.bot) return { admitted: false, reason: 'bot_not_listed' }
  return { admitted: false, reason: 'not_allowed' }
}

/**
 * Whether a Work's Mandate still holds under a Policy: an explicit one while
 * its requester is still allowed on that Source; an inferred one while the
 * Desk acts on inferred requests and every rule it relied on is still on
 * with the same words. A Mandate the Desk's owner granted (reassess) holds
 * while the Source is in the Policy.
 */
export function mandateHolds(mandate: Mandate, policy: PolicyBody, granted?: PolicyBody): boolean {
  const part = policy.sources[mandate.askedBy.sourceId]
  if (mandate.grantedBy) return part !== undefined
  if (mandate.strength === 'explicit') return part?.allowed.includes(mandate.askedBy.actor.id) === true
  if (!acceptsInferred(policy.acceptMode)) return false
  return mandate.rules.every(id => {
    const now = policy.rules.find(rule => rule.id === id)
    const then = granted?.rules.find(rule => rule.id === id)
    return now?.enabled === true && (then === undefined || then.text === now.text)
  })
}

/** Why a Policy change bears on a Work's Mandate; empty when it does not. */
export function policyEffects(mandate: Mandate, before: PolicyBody, after: PolicyBody): string[] {
  const reasons: string[] = []
  const asker = mandate.askedBy.actor.name ?? mandate.askedBy.actor.id
  const was = before.sources[mandate.askedBy.sourceId]
  const now = after.sources[mandate.askedBy.sourceId]
  if (mandate.strength === 'explicit' && !mandate.grantedBy && was?.allowed.includes(mandate.askedBy.actor.id) && !now?.allowed.includes(mandate.askedBy.actor.id)) {
    reasons.push(`${asker}, who asked for this Work, may no longer start work on this Source`)
  }
  if (mandate.grantedBy && was && !now) reasons.push('the Source this Work came from was removed from the Policy')
  if (mandate.strength === 'inferred') {
    if (acceptsInferred(before.acceptMode) && !acceptsInferred(after.acceptMode)) reasons.push(`the Desk no longer acts on inferred requests (accept mode ${after.acceptMode})`)
    for (const id of mandate.rules) {
      const then = before.rules.find(rule => rule.id === id)
      const rule = after.rules.find(entry => entry.id === id)
      if (!rule) {
        if (then) reasons.push(`rule ${id}, which this Work relies on, was removed`)
      } else if (!then) reasons.push(`rule ${id}, which this Work relied on, is back and reads: ${rule.text}`)
      else if (!rule.enabled && then.enabled) reasons.push(`rule ${id}, which this Work relies on, was turned off`)
      else if (then && then.text !== rule.text) reasons.push(`rule ${id}, which this Work relies on, now reads: ${rule.text}`)
    }
  }
  return reasons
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

const EVENTS: readonly SignalEvent[] = ['opened', 'comment', 'review', 'check']
const FROM: readonly AdmissionRule['from'][] = ['allowed', 'bots', 'anyone']

function admissionRows(value: unknown, source: string): AdmissionRule[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError(`${source}.admission must be a list`)
  return value.map((entry, index) => {
    const row = record(entry, `${source}.admission[${index}]`)
    const from = FROM.find(option => option === row.from)
    if (!from) throw new TypeError(`${source}.admission[${index}].from must be allowed, bots or anyone`)
    const event = row.event === undefined ? undefined : EVENTS.find(option => option === row.event)
    if (row.event !== undefined && !event) throw new TypeError(`${source}.admission[${index}].event must be one of ${EVENTS.join(', ')}`)
    if (row.topic !== undefined && (typeof row.topic !== 'string' || !row.topic.trim())) throw new TypeError(`${source}.admission[${index}].topic must be a non-empty string`)
    const topic = typeof row.topic === 'string' ? row.topic.trim() : undefined
    return { from, ...(event ? { event } : {}), ...(topic ? { topic } : {}) }
  })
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
    const admission = admissionRows(entry.admission, id)
    sources[id] = { allowed: strings(entry.allowed, `${id}.allowed`), bots: strings(entry.bots, `${id}.bots`), ...(admission.length ? { admission } : {}) }
  }
  return { acceptMode: mode, rules, sources }
}

export const name = '@tnega/desk-policy'
