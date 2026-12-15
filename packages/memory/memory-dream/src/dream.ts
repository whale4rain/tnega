import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { LLMAdapter } from '@tnega/agent'
import { workspaceStateDir } from '@tnega/home'
import { applyMemoryOps, MEMORY_OPS_FORMAT, memorySnapshot, readMemoryOps, type MemoryService } from '@tnega/memory'
import { SessionNotFoundError, type SessionEvent } from '@tnega/session'
import type { SessionStore, SessionSummary } from '@tnega/session-store'

const MAX_MESSAGE_CHARS = 1_500
const LEDGER_VERSION = 1

export const DREAM_DEFAULTS = {
  /** A session is dreamed only after it has been quiet this long. */
  idleMs: 10 * 60_000,
  /** Sessions folded into one dream; the rest wait for the next one. */
  maxSessions: 8,
  /** Transcript characters sent in one dream, shared by its sessions. */
  maxSourceChars: 24_000,
} as const

export const DREAM_PROMPT = `You are dreaming: quietly reviewing recent conversations in one workspace to keep its memory folder up to date.
You see the memory folder, new conversation excerpts, and facts subagents suggested keeping (they could not write memory themselves; keep only those that are durable and supported).
${MEMORY_OPS_FORMAT}
Keep only stable project conventions, architectural decisions, preferences the user stated for this project, and facts that are hard to recover from the repository. Drop facts the conversations show are no longer true.`

export type DreamStatus = 'updated' | 'unchanged' | 'idle' | 'failed'

export interface DreamOutcome {
  status: DreamStatus
  /** Epoch milliseconds when the dream finished. */
  at: number
  /** Sessions read in this dream. */
  sessions: number
  reason?: string
}

interface LedgerEntry {
  /** Last session event folded into memory. */
  seq: number
  /** Event count at that point; a different count means the session changed. */
  eventCount: number
}

export interface DreamLedger {
  version: typeof LEDGER_VERSION
  sessions: Record<string, LedgerEntry>
  last?: DreamOutcome
}

export function dreamLedgerFile(workspace: string): string {
  return join(workspaceStateDir(workspace), 'memory-dream.json')
}

function isEntry(value: unknown): value is LedgerEntry {
  return typeof value === 'object' && value !== null
    && typeof Reflect.get(value, 'seq') === 'number'
    && typeof Reflect.get(value, 'eventCount') === 'number'
}

function isOutcome(value: unknown): value is DreamOutcome {
  if (typeof value !== 'object' || value === null) return false
  const status: unknown = Reflect.get(value, 'status')
  return (status === 'updated' || status === 'unchanged' || status === 'idle' || status === 'failed')
    && typeof Reflect.get(value, 'at') === 'number'
    && typeof Reflect.get(value, 'sessions') === 'number'
}

export async function readDreamLedger(file: string): Promise<DreamLedger> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { version: LEDGER_VERSION, sessions: {} }
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // A damaged ledger only costs one repeated dream; memory itself is untouched.
    return { version: LEDGER_VERSION, sessions: {} }
  }
  const ledger: DreamLedger = { version: LEDGER_VERSION, sessions: {} }
  if (typeof parsed !== 'object' || parsed === null) return ledger
  const sessions: unknown = Reflect.get(parsed, 'sessions')
  if (typeof sessions === 'object' && sessions !== null) {
    for (const [id, entry] of Object.entries(sessions)) {
      if (isEntry(entry)) ledger.sessions[id] = { seq: entry.seq, eventCount: entry.eventCount }
    }
  }
  const last: unknown = Reflect.get(parsed, 'last')
  if (isOutcome(last)) ledger.last = last
  return ledger
}

async function writeDreamLedger(file: string, ledger: DreamLedger): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

function clip(text: string, limit: number): string {
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)} …` : trimmed
}

/**
 * The conversation since the last dream, as plain turns. Tool calls and their
 * results stay out: memory keeps what was said and decided, not what a tool
 * printed.
 */
export function conversationSince(events: readonly SessionEvent[], afterSeq: number): { lines: string[]; lastSeq: number } {
  const lines: string[] = []
  let lastSeq = afterSeq
  for (const event of events) {
    if (event.seq <= afterSeq) continue
    lastSeq = Math.max(lastSeq, event.seq)
    if (event.type === 'user/message') {
      // Messages from other agents are not the user's words.
      if (event.payload.name?.startsWith('agent:')) continue
      const text = clip(event.payload.content, MAX_MESSAGE_CHARS)
      if (text) lines.push(`User: ${text}`)
    } else if (event.type === 'assistant/message') {
      const text = clip(event.payload.content, MAX_MESSAGE_CHARS)
      if (text) lines.push(`Assistant: ${text}`)
    }
  }
  return { lines, lastSeq }
}

/**
 * Sessions that changed since their last dream and have since gone quiet, oldest first.
 *
 * A session's `updatedAt` is its file's modification time, which on Windows can
 * land a few milliseconds *after* `Date.now()` because the file system rounds it
 * up. Such a session was just written, so its quiet time is zero rather than
 * negative; without the clamp an explicit dream (`idleMs` 0) skipped the session
 * it was asked to read.
 */
export function pendingSessions(
  sessions: readonly SessionSummary[],
  ledger: DreamLedger,
  now: number,
  idleMs: number,
): SessionSummary[] {
  return sessions
    .filter(session => ledger.sessions[session.id]?.eventCount !== session.eventCount)
    .filter(session => Math.max(0, now - session.updatedAt) >= idleMs)
    .sort((a, b) => a.updatedAt - b.updatedAt)
}

export interface DreamOptions {
  workspace: string
  /** Where the workspace's Sessions are read from (`ctx.sessionStore`). */
  sessions: SessionStore
  memory: MemoryService
  llm: LLMAdapter
  /** Defaults to the workspace's state folder under the tnega home. */
  ledgerFile?: string
  idleMs?: number
  maxSessions?: number
  maxSourceChars?: number
  now?: () => number
  signal?: AbortSignal
}

/**
 * One dream over a workspace: read every session that changed since the last
 * dream, ask the model for the updated project memory in one request, write
 * it, then remember how far each session was read. A failed request leaves the
 * ledger alone so the same conversations are read again next time.
 */
export async function dreamWorkspace(options: DreamOptions): Promise<DreamOutcome> {
  const now = options.now ?? Date.now
  const ledgerFile = options.ledgerFile ?? dreamLedgerFile(options.workspace)
  const ledger = await readDreamLedger(ledgerFile)
  const all = await options.sessions.list(options.workspace)
  const pending = pendingSessions(all, ledger, now(), options.idleMs ?? DREAM_DEFAULTS.idleMs)
    .slice(0, options.maxSessions ?? DREAM_DEFAULTS.maxSessions)

  const finish = async (outcome: Omit<DreamOutcome, 'at'>): Promise<DreamOutcome> => {
    const done: DreamOutcome = { ...outcome, at: now() }
    ledger.last = done
    // Forget deleted sessions so the ledger does not grow forever.
    const live = new Set(all.map(session => session.id))
    for (const id of Object.keys(ledger.sessions)) if (!live.has(id)) delete ledger.sessions[id]
    await writeDreamLedger(ledgerFile, ledger)
    return done
  }

  const candidates = await options.memory.candidates('project')
  if (!pending.length && !candidates.length) return finish({ status: 'idle', sessions: 0, reason: 'nothing new' })

  const budget = Math.floor((options.maxSourceChars ?? DREAM_DEFAULTS.maxSourceChars) / Math.max(1, pending.length))
  const excerpts: string[] = []
  const advanced = new Map<string, LedgerEntry>()
  for (const session of pending) {
    options.signal?.throwIfAborted()
    const since = ledger.sessions[session.id]?.seq ?? 0
    const events: SessionEvent[] = []
    try {
      for await (const event of options.sessions.read(options.workspace, session.id, since)) events.push(event)
    } catch (error) {
      // Deleted since it was listed: the other sessions still dream.
      if (error instanceof SessionNotFoundError) continue
      throw error
    }
    const { lines, lastSeq } = conversationSince(events, since)
    advanced.set(session.id, { seq: lastSeq, eventCount: session.eventCount })
    if (!lines.length) continue
    // Keep the newest turns when a session is longer than its share.
    let text = lines.join('\n')
    if (text.length > budget) text = `…\n${text.slice(text.length - budget)}`
    excerpts.push(`<session title="${session.title.replace(/"/g, "'")}">\n${text}\n</session>`)
  }

  const advance = (): void => {
    for (const [id, entry] of advanced) ledger.sessions[id] = entry
  }
  if (!excerpts.length && !candidates.length) {
    advance()
    return finish({ status: 'unchanged', sessions: pending.length, reason: 'no new conversation' })
  }

  const snapshot = await memorySnapshot(options.memory, 'project')
  const suggested = candidates.length
    ? `\n<subagent-candidates>\n${candidates.map(candidate => `- ${candidate.text}`).join('\n')}\n</subagent-candidates>`
    : ''
  let reply: string
  try {
    const completion = await options.llm.complete([
      { role: 'system', content: DREAM_PROMPT },
      { role: 'user', content: `<memory-folder>\n${snapshot}\n</memory-folder>\n<conversations>\n${excerpts.join('\n\n')}\n</conversations>${suggested}` },
    ], [], options.signal ? { signal: options.signal } : {})
    reply = completion.content?.trim() ?? ''
  } catch (error) {
    if (options.signal?.aborted) throw error
    return finish({ status: 'failed', sessions: pending.length, reason: error instanceof Error ? error.message : 'dream request failed' })
  }
  if (!reply) return finish({ status: 'failed', sessions: pending.length, reason: 'empty reply' })
  // A reply cut off or not in the format changes nothing and keeps the queue and the ledger.
  const ops = readMemoryOps(reply)
  if (!ops) return finish({ status: 'failed', sessions: pending.length, reason: 'reply is not memory operations' })
  const outcome = await applyMemoryOps(options.memory, 'project', ops, 'dream')
  // Candidates were weighed whether or not they were kept.
  await options.memory.clearCandidates('project', candidates.map(candidate => candidate.id))
  advance()
  if (!outcome.applied) {
    return finish({ status: 'unchanged', sessions: pending.length, ...(outcome.failed.length ? { reason: outcome.failed.join('; ') } : {}) })
  }
  return finish({ status: 'updated', sessions: pending.length, ...(outcome.failed.length ? { reason: outcome.failed.join('; ') } : {}) })
}
