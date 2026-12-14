import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agents, type LLMAdapter } from '@tnega/agent'
import { agentAddress, type BoxEnvelope } from '@tnega/box'
import { Context } from '@tnega/core'
import type { SessionEvent } from '@tnega/session'
import { tools } from '../../../tools/src/index.js'
import { blackboardLocal } from '../../../project/blackboard-local/src/index.js'
import { boxBlackboard } from '../../../project/box-blackboard/src/index.js'
import { threadLocal } from '../../../project/thread-local/src/index.js'
import { projectLoop, type ProjectLoopConfig } from '../src/index.js'

/**
 * Attention replay: a scripted Project where four threads report close
 * together, then a burst of failures. It counts how often the coordinator is
 * woken and how many messages that puts in the main room, the numbers the
 * coordinator redesign is measured by (reports/coordinator-attention).
 *
 * Thread reports are sent straight into the Box, so the replay exercises only
 * delivery to the coordinator, not the threads' own models.
 */

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 50,
  })))
})

const project = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'Replay',
  coordinatorId: '44444444-4444-4444-8444-444444444444',
  goal: 'Ship four changes',
}

/** How long one coordinator model call takes in the replay. */
const COORDINATOR_STEP_MS = 120

type ReplayEvent = { at: number; thread: number; kind: BoxEnvelope['kind']; text: string }

/**
 * Seconds of the design page's example, scaled to tenths: A finishes, B asks,
 * C fails, D is blocked while the coordinator answers B; then six failures in
 * a burst from the same outage.
 */
const SCENARIO: readonly ReplayEvent[] = [
  { at: 0, thread: 0, kind: 'complete', text: 'A is done: PR opened.' },
  { at: 20, thread: 1, kind: 'request', text: 'Which branch should B target?' },
  { at: 60, thread: 2, kind: 'failed', text: 'C: provider returned 429.' },
  { at: 140, thread: 3, kind: 'blocked', text: 'D needs to push to main.' },
  ...[0, 1, 2, 3, 0, 1].map((thread, index) => ({
    at: 700 + index * 15, thread, kind: 'failed' as const, text: `Outage ${index + 1}: provider unavailable.`,
  })),
]

export interface ReplayResult {
  /** Coordinator turns started without a user message. */
  systemTurns: number
  /** Coordinator messages in the main room. */
  roomMessages: number
  /** Thread reports that entered a coordinator turn already running. */
  steered: number
  /** Most thread reports one coordinator turn took in. */
  largestBatch: number
  /** Longest wait from a report being sent to the coordinator reading it. */
  maxDelayMs: number
}

async function replay(loop: Partial<ProjectLoopConfig> = {}): Promise<ReplayResult> {
  const root = await mkdtemp(join(tmpdir(), 'tnega-replay-'))
  directories.push(root)
  const coordinator: LLMAdapter = {
    async complete(messages) {
      await new Promise(resolve => setTimeout(resolve, COORDINATOR_STEP_MS))
      const last = [...messages].reverse().find(message => message.role === 'user')
      const text = typeof last?.content === 'string' ? last.content : ''
      // A plain model narrates what it was told; that narration is what reaches the room.
      return { finishReason: 'stop', content: `Noted: ${text.split('\n').at(-1) ?? ''}` }
    },
  }
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(blackboardLocal, { root: join(root, 'blackboard') })
  await ctx.plugin(boxBlackboard, { projectId: project.id })
  await ctx.plugin(agents)
  await ctx.plugin(threadLocal, { projectId: project.id, root, llm: coordinator, permission: 'read-only', maxChildren: 4 })
  await ctx.plugin(projectLoop, { projectId: project.id, sweepIntervalMs: 0, ...loop })
  try {
    const root = await ctx.threads.ensureRoot(project)
    const children = []
    for (const label of ['A', 'B', 'C', 'D']) {
      children.push(await ctx.threads.spawn({ parentId: root.id, goal: `Change ${label}`, label }))
    }
    const sent = new Map<string, number>()
    const start = Date.now()
    for (const event of SCENARIO) {
      const wait = start + event.at - Date.now()
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      const envelope = await ctx.box.send({
        sender: agentAddress(children[event.thread]!.id),
        recipients: [agentAddress(root.id)],
        placement: { kind: 'thread', threadId: children[event.thread]!.id },
        kind: event.kind,
        text: event.text,
      })
      sent.set(envelope.messageId, Date.now())
    }
    // Wait until every report reached the coordinator and it went quiet.
    const agent = await ctx.threads.activate(root.id)
    const deadline = Date.now() + 20_000
    for (;;) {
      const pending = await ctx.box.inbox(agentAddress(root.id))
      if (!pending.length && agent.status === 'idle') {
        await new Promise(resolve => setTimeout(resolve, 300))
        if (!(await ctx.box.inbox(agentAddress(root.id))).length && agent.status === 'idle') break
      }
      if (Date.now() > deadline) throw new Error('replay did not settle')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    return measure(await agent.session.read(), await ctx.box.timeline(), sent, root.id)
  } finally {
    await ctx.fiber.dispose()
  }
}

function measure(events: readonly SessionEvent[], timeline: readonly BoxEnvelope[], sent: ReadonlyMap<string, number>, coordinatorId: string): ReplayResult {
  let systemTurns = 0
  let steered = 0
  let largestBatch = 0
  let maxDelayMs = 0
  let inTurn = false
  let sawModel = false
  let batch = 0
  for (const event of events) {
    if (event.type === 'turn/start') {
      inTurn = true
      sawModel = false
      batch = 0
      systemTurns += 1
      continue
    }
    if (event.type === 'turn/end') {
      inTurn = false
      largestBatch = Math.max(largestBatch, batch)
      continue
    }
    if (event.type === 'assistant/message') sawModel = true
    if (event.type !== 'user/message') continue
    const name = event.payload.name
    const id = typeof name === 'string' && name.startsWith('box:') ? name.slice(4) : undefined
    const at = id ? sent.get(id) : undefined
    if (at === undefined) continue
    batch += 1
    if (inTurn && sawModel) steered += 1
    maxDelayMs = Math.max(maxDelayMs, event.ts - at)
  }
  const roomMessages = timeline.filter(entry => entry.kind === 'agent-reply'
    && entry.placement.kind === 'main' && entry.sender.kind === 'agent' && entry.sender.id === coordinatorId).length
  return { systemTurns, roomMessages, steered, largestBatch, maxDelayMs }
}

/** The default timing scaled to the replay's clock (a coordinator step is 120 ms here, not ~10 s). */
const SCALED = { gatherMs: 40, maxGatherMs: 600 }

it('measures how often thread reports interrupt through the coordinator', async () => {
  const before = await replay({ batch: false })
  const after = await replay({ batch: SCALED })
  // `TNEGA_REPLAY_OUT=file` keeps the numbers for a before/after comparison.
  if (process.env.TNEGA_REPLAY_OUT) await appendFile(process.env.TNEGA_REPLAY_OUT, `${JSON.stringify({ before, after })}\n`)
  expect(before.steered).toBeGreaterThan(0)
  // Batched: no report enters a running turn, and reports arriving together share one.
  expect(after.steered).toBe(0)
  expect(after.largestBatch).toBeGreaterThanOrEqual(2)
  expect(after.roomMessages).toBeLessThanOrEqual(before.roomMessages)
  // The price: a report waits at most a turn and the longest gathering.
  expect(after.maxDelayMs).toBeLessThan(SCALED.maxGatherMs + 500)
}, 60_000)
