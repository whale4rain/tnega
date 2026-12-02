import type {
  Assessment,
  Assignment,
  AssignmentStatus,
  Decision,
  DecisionOutcome,
  DeskRecord,
  Disposition,
  Follow,
  InputKind,
  Mandate,
  OutboxMessage,
  OutboxPurpose,
  OutboxStatus,
  PolicyBody,
  PolicyRecord,
  QueuedSignal,
  ReplyPath,
  Report,
  ReportKind,
  Signal,
  SignalActor,
  SignalAddressed,
  SignalEvent,
  AdmissionRule,
  RuleJudgement,
  SourcePolicy,
  SourceRecord,
  Strength,
  Topic,
  TopicState,
  Work,
  WorkEndOutcome,
  WorkInput,
} from '@tnega/desk'

/**
 * Rows come back as JSON. These read them into the Desk's types field by
 * field, so a damaged row fails loudly instead of flowing on with the wrong shape.
 */

type Obj = Record<string, unknown>

export function obj(value: unknown, what: string): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${what} is not an object`)
  return Object.fromEntries(Object.entries(value))
}

function str(o: Obj, key: string): string {
  const value = o[key]
  if (typeof value !== 'string') throw new TypeError(`${key} is not a string`)
  return value
}

function optStr(o: Obj, key: string): string | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new TypeError(`${key} is not a string`)
  return value
}

function num(o: Obj, key: string): number {
  const value = o[key]
  if (typeof value !== 'number') throw new TypeError(`${key} is not a number`)
  return value
}

function optNum(o: Obj, key: string): number | undefined {
  const value = o[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number') throw new TypeError(`${key} is not a number`)
  return value
}

function bool(o: Obj, key: string): boolean {
  return o[key] === true
}

function list<T>(o: Obj, key: string, item: (value: unknown) => T): T[] {
  const value = o[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new TypeError(`${key} is not a list`)
  return value.map(item)
}

function strings(o: Obj, key: string): string[] {
  return list(o, key, entry => {
    if (typeof entry !== 'string') throw new TypeError(`${key} has a non-string entry`)
    return entry
  })
}

function oneOf<T extends string>(o: Obj, key: string, values: readonly T[]): T {
  const value = str(o, key)
  const found = values.find(entry => entry === value)
  if (found === undefined) throw new TypeError(`${key} is not one of ${values.join(', ')}`)
  return found
}

function record(o: Obj, key: string): Readonly<Record<string, unknown>> {
  const value = o[key]
  return value === undefined || value === null ? {} : obj(value, key)
}

const TOPIC_STATES: readonly TopicState[] = ['merged', 'closed', 'open']
const EVENTS: readonly SignalEvent[] = ['opened', 'comment', 'review', 'check']
const STRENGTHS: readonly Strength[] = ['explicit', 'inferred']
const ADDRESSED: readonly SignalAddressed[] = ['mention', 'direct']

export function desk(value: unknown): DeskRecord {
  const o = obj(value, 'desk')
  return { id: str(o, 'id'), workspace: str(o, 'workspace'), owner: str(o, 'owner'), createdAt: num(o, 'createdAt') }
}

export function source(value: unknown): SourceRecord {
  const o = obj(value, 'source')
  const hookId = optStr(o, 'hookId')
  const hookSecret = optStr(o, 'hookSecret')
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), kind: str(o, 'kind'), name: str(o, 'name'),
    ...(hookId !== undefined ? { hookId } : {}),
    ...(hookSecret !== undefined ? { hookSecret } : {}),
    config: record(o, 'config'), enabled: bool(o, 'enabled'), state: record(o, 'state'), createdAt: num(o, 'createdAt'),
  }
}

function actor(value: unknown): SignalActor {
  const o = obj(value, 'actor')
  const name = optStr(o, 'name')
  return { id: str(o, 'id'), ...(name !== undefined ? { name } : {}), bot: bool(o, 'bot') }
}

export function replyPath(value: unknown): ReplyPath {
  const o = obj(value, 'reply path')
  return { sourceId: str(o, 'sourceId'), address: record(o, 'address') }
}

export function signal(value: unknown): Signal {
  const o = obj(value, 'signal')
  const body = obj(o.body, 'body')
  const url = optStr(body, 'url')
  const addressed = o.addressed === undefined || o.addressed === null ? undefined : oneOf(o, 'addressed', ADDRESSED)
  const event = o.event === undefined || o.event === null ? undefined : oneOf(o, 'event', EVENTS)
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), sourceId: str(o, 'sourceId'), externalId: str(o, 'externalId'),
    at: num(o, 'at'), actor: actor(o.actor), ...(addressed ? { addressed } : {}), ...(event ? { event } : {}),
    body: { text: str(body, 'text'), ...(url !== undefined ? { url } : {}) },
    topicIds: strings(o, 'topicIds'), meta: record(o, 'meta'),
  }
}

function queued(value: unknown): QueuedSignal {
  const o = obj(value, 'queued signal')
  return { signalId: str(o, 'signalId'), strength: oneOf(o, 'strength', STRENGTHS), expiries: optNum(o, 'expiries') ?? 0 }
}

function assessment(value: unknown): Assessment {
  const o = obj(value, 'assessment')
  const deadline = optNum(o, 'deadline')
  return {
    id: str(o, 'id'), signalIds: strings(o, 'signalIds'), startedAt: num(o, 'startedAt'),
    ...(deadline !== undefined ? { deadline } : {}), expiries: optNum(o, 'expiries') ?? 0,
  }
}

function closed(value: unknown): { at: number; outcome: 'merged' | 'closed' } {
  const o = obj(value, 'closed')
  return { at: num(o, 'at'), outcome: oneOf(o, 'outcome', ['merged', 'closed']) }
}

export function topic(value: unknown): Topic {
  const o = obj(value, 'topic')
  const title = optStr(o, 'title')
  const url = optStr(o, 'url')
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), sourceId: str(o, 'sourceId'), externalKey: str(o, 'externalKey'),
    ...(title !== undefined ? { title } : {}), ...(url !== undefined ? { url } : {}),
    replyPaths: list(o, 'replyPaths', replyPath), queued: list(o, 'queued', queued),
    ...(o.assessment ? { assessment: assessment(o.assessment) } : {}),
    ...(o.closed ? { closed: closed(o.closed) } : {}),
  }
}

function admission(value: unknown): AdmissionRule {
  const o = obj(value, 'admission rule')
  const topic = optStr(o, 'topic')
  const event = o.event === undefined || o.event === null ? undefined : oneOf(o, 'event', EVENTS)
  return { from: oneOf(o, 'from', ['allowed', 'bots', 'anyone']), ...(event ? { event } : {}), ...(topic !== undefined ? { topic } : {}) }
}

function sourcePolicy(value: unknown): SourcePolicy {
  const o = obj(value, 'source policy')
  const rows = list(o, 'admission', admission)
  return { allowed: strings(o, 'allowed'), bots: strings(o, 'bots'), ...(rows.length ? { admission: rows } : {}) }
}

export function policyBody(value: unknown): PolicyBody {
  const o = obj(value, 'policy body')
  const sources: Record<string, SourcePolicy> = {}
  for (const [id, part] of Object.entries(record(o, 'sources'))) sources[id] = sourcePolicy(part)
  return {
    acceptMode: oneOf(o, 'acceptMode', ['off', 'observe', 'act']),
    rules: list(o, 'rules', entry => {
      const rule = obj(entry, 'rule')
      return { id: str(rule, 'id'), text: str(rule, 'text'), enabled: bool(rule, 'enabled') }
    }),
    sources,
  }
}

export function policy(value: unknown): PolicyRecord {
  const o = obj(value, 'policy')
  return {
    deskId: str(o, 'deskId'), version: num(o, 'version'), hash: str(o, 'hash'), body: policyBody(o.body),
    savedBy: str(o, 'savedBy'), savedAt: num(o, 'savedAt'),
  }
}

const OUTCOMES: readonly DecisionOutcome[] = ['accept', 'ignore', 'stop', 'unavailable', 'forecast']

export function disposition(value: unknown): Disposition {
  const o = obj(value, 'disposition')
  const kind = oneOf(o, 'kind', ['filtered', 'queued', 'fanned-out', 'decided', 'topic-state'])
  if (kind === 'filtered') return { kind, reason: str(o, 'reason') }
  if (kind === 'queued') {
    const back = o.handedBack ? obj(o.handedBack, 'handedBack') : undefined
    const reassessedBy = optStr(o, 'reassessedBy')
    return {
      kind, strength: oneOf(o, 'strength', STRENGTHS),
      ...(back ? { handedBack: { workId: str(back, 'workId'), reason: str(back, 'reason') } } : {}),
      ...(reassessedBy !== undefined ? { reassessedBy } : {}),
    }
  }
  if (kind === 'fanned-out') return { kind, workIds: strings(o, 'workIds') }
  if (kind === 'topic-state') return { kind, state: oneOf(o, 'state', TOPIC_STATES), workIds: strings(o, 'workIds') }
  return { kind, decisionId: str(o, 'decisionId'), outcome: oneOf(o, 'outcome', OUTCOMES) }
}

function judgement(value: unknown): RuleJudgement {
  const o = obj(value, 'judgement')
  return { ruleId: str(o, 'ruleId'), applies: bool(o, 'applies'), why: str(o, 'why') }
}

export function decision(value: unknown): Decision {
  const o = obj(value, 'decision')
  const workId = optStr(o, 'workId')
  const would = o.would ? obj(o.would, 'would') : undefined
  const review = o.review ? obj(o.review, 'review') : undefined
  const note = review ? optStr(review, 'note') : undefined
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), topicId: str(o, 'topicId'), outcome: oneOf(o, 'outcome', OUTCOMES),
    signalIds: strings(o, 'signalIds'), reason: str(o, 'reason'), policyVersion: num(o, 'policyVersion'),
    ...(workId !== undefined ? { workId } : {}), at: num(o, 'at'),
    ...(o.judgements ? { judgements: list(o, 'judgements', judgement) } : {}),
    ...(would ? { would: { title: str(would, 'title'), scope: str(would, 'scope') } } : {}),
    ...(review ? { review: { right: bool(review, 'right'), by: str(review, 'by'), at: num(review, 'at'), ...(note !== undefined ? { note } : {}) } } : {}),
  }
}

function mandate(value: unknown): Mandate {
  const o = obj(value, 'mandate')
  const askedBy = obj(o.askedBy, 'askedBy')
  const budget = obj(o.budget, 'budget')
  return {
    askedBy: { sourceId: str(askedBy, 'sourceId'), actor: actor(askedBy.actor) },
    topicId: str(o, 'topicId'), strength: oneOf(o, 'strength', STRENGTHS), scope: str(o, 'scope'),
    rules: strings(o, 'rules'), policyVersion: num(o, 'policyVersion'),
    budget: { tokens: num(budget, 'tokens'), minutes: num(budget, 'minutes') },
    ...(optStr(o, 'grantedBy') !== undefined ? { grantedBy: str(o, 'grantedBy') } : {}),
  }
}

const INPUT_KINDS: readonly InputKind[] = ['signal', 'note', 'notice']
const REPORT_KINDS: readonly ReportKind[] = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']
const END_OUTCOMES: readonly WorkEndOutcome[] = ['completed', 'merged', 'closed', 'dropped', 'stopped']

function input(value: unknown): WorkInput {
  const o = obj(value, 'input')
  const signalId = optStr(o, 'signalId')
  const deliveredAt = optNum(o, 'deliveredAt')
  const readAt = optNum(o, 'readAt')
  return {
    id: str(o, 'id'), kind: oneOf(o, 'kind', INPUT_KINDS), ...(signalId !== undefined ? { signalId } : {}),
    text: str(o, 'text'), at: num(o, 'at'), ...(deliveredAt !== undefined ? { deliveredAt } : {}),
    ...(readAt !== undefined ? { readAt } : {}),
  }
}

function report(value: unknown): Report {
  const o = obj(value, 'report')
  const question = optStr(o, 'question')
  return { kind: oneOf(o, 'kind', REPORT_KINDS), text: str(o, 'text'), ...(question !== undefined ? { question } : {}), at: num(o, 'at') }
}

export function work(value: unknown): Work {
  const o = obj(value, 'work')
  const origin = obj(o.origin, 'origin')
  const ask = o.ask ? obj(o.ask, 'ask') : undefined
  const delivery = o.delivery ? obj(o.delivery, 'delivery') : undefined
  const ended = o.ended ? obj(o.ended, 'ended') : undefined
  const reason = ended ? optStr(ended, 'reason') : undefined
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), title: str(o, 'title'), mandate: mandate(o.mandate),
    origin: { signalId: str(origin, 'signalId'), signalIds: strings(origin, 'signalIds'), topicId: str(origin, 'topicId') },
    replyPaths: list(o, 'replyPaths', replyPath), inputs: list(o, 'inputs', input),
    ...(ask ? { ask: { question: str(ask, 'question'), at: num(ask, 'at') } } : {}),
    ...(o.latestReport ? { latestReport: report(o.latestReport) } : {}),
    ...(delivery ? { delivery: { error: str(delivery, 'error'), at: num(delivery, 'at') } } : {}),
    ...(o.handedBack ? { handedBack: strings(o, 'handedBack') } : {}),
    ...(ended ? { ended: { at: num(ended, 'at'), by: str(ended, 'by'), outcome: oneOf(ended, 'outcome', END_OUTCOMES), ...(reason !== undefined ? { reason } : {}) } } : {}),
    createdAt: num(o, 'createdAt'),
  }
}

export function follow(value: unknown): Follow {
  const o = obj(value, 'follow')
  return {
    deskId: str(o, 'deskId'), topicId: str(o, 'topicId'), workId: str(o, 'workId'), own: bool(o, 'own'), context: bool(o, 'context'),
    ...(o.closed ? { closed: closed(o.closed) } : {}),
  }
}

const ASSIGNMENT_STATUS: readonly AssignmentStatus[] = ['pending', 'running', 'ended']

export function assignment(value: unknown): Assignment {
  const o = obj(value, 'assignment')
  const threadId = optStr(o, 'threadId')
  const startedAt = optNum(o, 'startedAt')
  const endedAt = optNum(o, 'endedAt')
  const endReason = optStr(o, 'endReason')
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), workId: str(o, 'workId'),
    ...(threadId !== undefined ? { threadId } : {}), status: oneOf(o, 'status', ASSIGNMENT_STATUS), createdAt: num(o, 'createdAt'),
    ...(startedAt !== undefined ? { startedAt } : {}), ...(endedAt !== undefined ? { endedAt } : {}),
    ...(endReason !== undefined ? { endReason } : {}),
  }
}

const PURPOSES: readonly OutboxPurpose[] = ['ack', 'answer', 'result', 'ask']
const OUTBOX_STATUS: readonly OutboxStatus[] = ['pending', 'sent', 'dropped']

export function outbox(value: unknown): OutboxMessage {
  const o = obj(value, 'outbox message')
  const workId = optStr(o, 'workId')
  const externalId = optStr(o, 'externalId')
  const lastError = optStr(o, 'lastError')
  const dropped = o.dropped ? obj(o.dropped, 'dropped') : undefined
  const sendingUntil = optNum(o, 'sendingUntil')
  return {
    id: str(o, 'id'), deskId: str(o, 'deskId'), ...(workId !== undefined ? { workId } : {}), topicId: str(o, 'topicId'),
    replyPath: replyPath(o.replyPath), purpose: oneOf(o, 'purpose', PURPOSES), text: str(o, 'text'),
    status: oneOf(o, 'status', OUTBOX_STATUS), ...(externalId !== undefined ? { externalId } : {}),
    failures: num(o, 'failures'), ...(lastError !== undefined ? { lastError } : {}),
    ...(dropped ? { dropped: { at: num(dropped, 'at'), reason: str(dropped, 'reason') } } : {}),
    queuedAt: num(o, 'queuedAt'), ...(sendingUntil !== undefined ? { sendingUntil } : {}),
  }
}
