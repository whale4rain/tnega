import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { findInterruptedTurn, recoverInterruptedTurn, type AgentRegistry, type InterruptedTurn, type LiveAgent } from '@tnega/agent'
import { USER_ADDRESS, type BoxEnvelope, type BoxService } from '@tnega/box'
import type { Context, Plugin } from '@tnega/core'
import { SessionLog, type SessionEvent } from '@tnega/session'
import type { ThreadRecord, ThreadService } from '@tnega/thread'

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export interface ProjectLoopConfig {
  projectId: string
  /** Pausing preserves queued envelopes without starting or steering Agents. */
  isPaused?: () => boolean
  /** 挂载时重投未确认的消息并补发未发布的回复；默认 true。 */
  recover?: boolean
  /**
   * 兜底重扫间隔（毫秒）。`box/sent` 与 `agent/status` 会立即触发一次投递，这个间隔
   * 只覆盖「没有任何事件到达」的情况；设为 0 关闭定时兜底。
   */
  sweepIntervalMs?: number
  /**
   * @deprecated Kept so extensions that pass it still type-check. The
   * coordinator's turns that only threads or signals started are silent in
   * the main conversation now, settled or not.
   */
  settles?: SettleRule
  /**
   * How thread reports reach the coordinator. They are held while it runs,
   * gathered for a moment once it is idle, and delivered as one turn, a
   * limited number of times per window. `false` delivers each report on its
   * own, steering it into a running turn (the behaviour before batching).
   */
  batch?: ReportBatching | false
  /**
   * Threads whose messages to the coordinator never wake it: every kind but
   * a `request` (an approval the thread waits on), failures too, only joins
   * its context, even the report that ends the last work it had out, and such
   * a thread's work does not count as work still out for the others. For
   * threads whose results reach the person another way (an extension's own
   * screen). `unread`: such a message does not even join the coordinator's
   * context (it is delivered, sets the thread's state and is acknowledged),
   * for an extension whose coordinator reads that work through its own tools;
   * `onReport` notes for such a thread are not shown either. Only the
   * coordinator's direct children are read this way.
   */
  quietReports?: (thread: ThreadRecord) => QuietReports
}

/** How a thread's messages reach the coordinator: `false` as usual, `true` quiet, `unread` quiet and kept out of its context. */
export type QuietReports = boolean | 'unread'

/** Timing of the coordinator's report batches. */
export interface ReportBatching {
  /** How long a batch gathers once the coordinator is idle and a report waits. */
  gatherMs?: number
  /**
   * The longest gathering. After a batch the coordinator handled without a
   * word to the user, the next one gathers twice as long, up to this; the user
   * writing, or a batch that needed the user, resets it to `gatherMs`.
   */
  maxGatherMs?: number
}

export const DEFAULT_REPORT_BATCHING: Required<ReportBatching> = {
  gatherMs: 2_000,
  maxGatherMs: 30_000,
}

/** Whether one successful tool call settles one input of the coordinator's turn. */
export type SettleRule = (call: { name: string; args: Readonly<Record<string, unknown>> }, input: { senderId: string; kind: string }) => boolean

export const DEFAULT_SWEEP_INTERVAL_MS = 15_000

type ArtifactRef = BoxEnvelope['refs'][number]

/** One coordinator's batch timing: its envelopes stay in the Box until delivered. */
interface ReportBatch {
  /** Set while the batch gathers. */
  timer: ReturnType<typeof setTimeout> | undefined
  /** Gathering is over: the next pass delivers. */
  ready: boolean
  /** How long the next batch gathers. */
  gatherMs: number
  /** When the last batch went out, to see whether its turn spoke to the user. */
  sentAt: number | undefined
}

/**
 * 读产物索引需要的那一小块 Blackboard 面。Project Loop 不依赖具体的 Blackboard 包：
 * 作用域里没有 Blackboard 时，回复照常发布，只是不带产物卡片。
 */
interface IndexedArtifact {
  id: string
  author: string
  createdAt: number
  updatedAt: number
  deleted?: boolean
  data: unknown
}
interface ArtifactIndex {
  list(kind: 'artifact'): Promise<readonly IndexedArtifact[]>
  history(kind: 'artifact', id: string): Promise<readonly IndexedArtifact[]>
}

function artifactRef(data: unknown): ArtifactRef | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { hash, size, mediaType } = data as Record<string, unknown>
  if (typeof hash !== 'string' || typeof size !== 'number' || typeof mediaType !== 'string') return undefined
  return { hash, size, mediaType }
}

/**
 * 送给协调者时只进上下文、不起新一轮的信封。
 *
 * 结果留在完成它的 Thread 里：协调者知道它发生了，但不在主对话里复述。只有需要决定的
 * `request` / `blocked` / `failed` 才唤醒协调者 —— 它要么自己回答，要么转问用户。
 */
const QUIET_FOR_COORDINATOR: ReadonlySet<BoxEnvelope['kind']> = new Set(['complete', 'progress', 'notice'])

/** Thread states that mean the coordinator still has work out. */
const RUNNING_STATES: ReadonlySet<ThreadRecord['state']> = new Set(['working', 'waiting'])

/**
 * Appended to the report that finishes the last work the coordinator had out.
 * That report starts a turn: the work it handed out has ended, so it closes
 * the loop with the user instead of staying silent.
 */
export const ALL_DONE_NOTE = '[Every thread you started has now finished. Check whether anything is left for you: start dependent work, or combine the results. Then tell the user once with send_project_message, in one or two sentences that link each finished thread, what is ready and anything they must decide. Do not repeat the reports.]'

const TERMINAL_KINDS: Partial<Record<BoxEnvelope['kind'], ThreadRecord['state']>> = {
  complete: 'done',
  blocked: 'blocked',
  failed: 'failed',
  request: 'waiting',
  progress: 'working',
}

/**
 * 自动发布的回复的稳定 ID。
 *
 * 由 `projectId` / `agentId` / Session 事件 ID 派生，因此同一段模型输出无论发布几次都得到
 * 同一个 `messageId`：崩溃后重新发布会被 Box 的幂等路径吸收，而不是产生第二条消息。
 */
export function publishedMessageId(
  projectId: string,
  agentId: string,
  sessionEventId: string,
): string {
  return createHash('sha256')
    .update(`${projectId} ${agentId} ${sessionEventId}`)
    .digest('hex')
    .slice(0, 32)
}

/**
 * 投递给 Agent 的消息在 Session 里的署名。
 *
 * Durable inbox 的 `content` 只接受模型消息数组 —— 它是这条输入进入模型时的形状。
 * 因此信封身份不放进消息体，而是放进这条 user 消息的 `name`：Session 的
 * `user/message` 事件因此记下了「这条输入来自哪个 Box 信封」，`messageId` 就是去重键。
 * 发送者不再另存一份：它由 Box 里的同一个 `messageId` 决定，不复制就不会漂移。
 */
export function boxMessageName(messageId: string): string {
  return `box:${messageId}`
}

const REPORT_LABEL: Partial<Record<BoxEnvelope['kind'], string>> = {
  complete: 'Report',
  progress: 'Progress',
  request: 'Request',
  blocked: 'Blocked',
  failed: 'Failed',
}

/**
 * Appended to work handed to a thread. A thread's final answer is the message
 * the user reads in it, so it should read like a colleague reporting back,
 * whatever detail the brief asked for.
 */
export const REPORT_REMINDER = '[When you finish, your final answer is your report in this thread. Write it like a colleague\'s chat message: what is done or found, with links, and what the reader must decide (say nothing about decisions when there are none). Take the room the outcome needs and no more. Leave out the steps, checks, commands and raw output; longer evidence belongs in an artifact, which shows as a card under your report, so mention it by title rather than by ID.]'

function excerpt(text: string, max = 160): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * What an Agent reads for one envelope: the text, preceded by who is speaking
 * and what it answers when that is not obvious. A report from a child says
 * which thread sent it; a reply says which message it answers. The parent's
 * brief and plain user messages go in unchanged.
 */
export function renderEnvelope(
  envelope: BoxEnvelope,
  context: { label: (agentId: string) => string | undefined; source?: BoxEnvelope | undefined; reader?: string },
): string {
  const lines: string[] = []
  const kind = REPORT_LABEL[envelope.kind]
  if (kind && envelope.sender.kind === 'agent') {
    lines.push(`[${kind} from thread "${context.label(envelope.sender.id) ?? envelope.sender.id}" (${envelope.sender.id})]`)
  }
  const source = context.source
  if (source) {
    const who = source.sender.kind === 'user'
      ? 'the user'
      : source.sender.id === context.reader ? 'your message' : `"${context.label(source.sender.id) ?? source.sender.id}"`
    lines.push(`[In reply to ${who}: "${excerpt(source.text)}"]`)
  }
  return lines.length ? `${lines.join('\n')}\n\n${envelope.text}` : envelope.text
}

function boxIdOfName(name: unknown): string | undefined {
  return typeof name === 'string' && name.startsWith('box:') ? name.slice(4) : undefined
}

/** 这条 Box 消息是否已经作为输入进入过该 Session。 */
function admitted(events: readonly SessionEvent[], messageId: string): boolean {
  return events.some(event => event.type === 'user/message'
    && event.payload.name === boxMessageName(messageId))
}

/** 该 Session 里最后一次收到的 Box 消息，用作后续回复的因果引用。 */
function lastInboundMessageId(events: readonly SessionEvent[]): string | undefined {
  let found: string | undefined
  for (const event of events) {
    if (event.type !== 'user/message') continue
    const id = boxIdOfName(event.payload.name)
    if (id) found = id
  }
  return found
}

/**
 * 从 Session 事件里挑出「面向用户的回复」。
 *
 * 带工具调用的 assistant 消息是执行过程中的中间叙述，属于 Thread 的执行记录，不作为
 * 对话消息发布；只有不带工具调用、且有正文的那条才是这一轮的回复。
 */
function isReply(event: SessionEvent): event is SessionEvent & {
  payload: { content: string; toolCalls?: unknown[] }
} {
  if (event.type !== 'assistant/message') return false
  const payload = event.payload
  return typeof payload.content === 'string'
    && payload.content.trim().length > 0
    && !(Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0)
}

/** Coordinator tools that settle a thread's ask without the user. */
const SETTLING_TOOLS: ReadonlySet<string> = new Set(['decide_thread_approval', 'send_thread_message'])

/**
 * @deprecated The coordinator's turns that the user did not start are silent
 * now (see {@link userTurn}); this finer rule is no longer consulted.
 *
 * Whether the coordinator's final answer for this turn is only narration of a
 * hand-off it already completed: the turn was started by threads, not the
 * user, and the coordinator answered them with a tool (an approval decision or
 * a message to the thread). The room stays for the user; that narration stays
 * in the coordinator's execution details. A turn that ends without settling
 * the ask (for example, a question for the user) is still published.
 */
export function settledAgentTurn(
  history: readonly SessionEvent[],
  replyId: string,
  source: (messageId: string) => { senderId: string; approval: boolean; kind?: string } | undefined,
  settles?: SettleRule,
): boolean {
  const end = history.findIndex(event => event.id === replyId)
  if (end < 0) return false
  let start = end
  while (start > 0 && history[start]!.type !== 'turn/start') start -= 1
  const inputs: { id: string; senderId: string; approval: boolean; kind?: string; settled: boolean }[] = []
  const calls = new Map<string, Extract<SessionEvent, { type: 'tool/call' }>>()
  for (const event of history.slice(start, end)) {
    if (event.type === 'user/message') {
      const id = boxIdOfName(event.payload.name)
      const input = id ? source(id) : undefined
      if (!id || !input) return false
      inputs.push({ id, ...input, settled: false })
    } else if (event.type === 'tool/call' && (SETTLING_TOOLS.has(String(event.payload.name)) || settles)) {
      calls.set(event.payload.id, event)
    } else if (event.type === 'tool/result' && event.payload.ok) {
      const call = calls.get(event.payload.toolCallId)
      const args = call?.payload.arguments
      if (!call || !args || typeof args !== 'object' || Array.isArray(args)) continue
      for (const input of inputs) {
        if (call.payload.name === 'decide_thread_approval'
          && 'request_id' in args && args.request_id === input.id) input.settled = true
        if (call.payload.name === 'send_thread_message' && !input.approval
          && 'thread_id' in args && args.thread_id === input.senderId) input.settled = true
        if (settles?.({ name: String(call.payload.name), args: Object.fromEntries(Object.entries(args)) }, { senderId: input.senderId, kind: input.kind ?? '' })) input.settled = true
      }
    }
  }
  return inputs.length > 0 && inputs.every(input => input.settled)
}

/**
 * Whether the user spoke in the coordinator turn that ends with this reply: a
 * message of theirs in the main room started it or was steered into it. A turn
 * started only by threads or the system is silent in the main room: what the
 * user must see, the coordinator sends on purpose (send_project_message).
 */
export function userTurn(
  history: readonly SessionEvent[],
  replyId: string,
  fromUser: (messageId: string) => boolean,
): boolean {
  const end = history.findIndex(event => event.id === replyId)
  if (end < 0) return true
  let start = end
  while (start > 0 && history[start]!.type !== 'turn/start') start -= 1
  return history.slice(start, end).some(event => {
    if (event.type !== 'user/message') return false
    const id = boxIdOfName(event.payload.name)
    // Input that did not come through the Box (a direct prompt) is the user's.
    return id === undefined || fromUser(id)
  })
}

/**
 * Project Loop：Project 级的协作循环，装在 Project 作用域里。
 *
 * 它只做四件事，都不涉及模型与对话内容：
 *
 * 1. **投递**。把未确认的 Box 信封送进收件 Agent 的 durable inbox，收件 Session 准入并
 *    冲刷之后才确认；`messageId` 已经在 Session 里出现过就只补确认，不重复进入模型。
 * 2. **唤醒**。空闲的收件 Agent 用 `followup` 起一轮；运行中的用 `steer`，在新消息到达
 *    的下个安全 step 边界进入，绝不打断正在进行的工具调用。给协调者的回报与通知只用
 *    `inject` 暂存进上下文、不唤醒：结果留在 Thread 里，主对话只在需要用户时出声。
 * 3. **发布**。Agent 的 Session 落入面向用户的回复后自动发布到 Box，让主对话与 Thread
 *    面板各自看到自己那条时间线。
 * 4. **回报**。`complete` / `blocked` / `failed` / `request` 这类信封到达时更新发送方
 *    Thread 的状态；子 Thread 自己没回报时，用这轮的结论补一条给父 Agent。
 *
 * 它不替代单个 Agent 的模型请求与工具执行 —— 每个 Thread 仍由自己的 Agent Loop 驱动，
 * 每个 Agent 恰有自己的 Session。
 */
export class ProjectLoopRuntime {
  private readonly projectId: string
  private readonly box: BoxService
  private readonly threads: ThreadService
  private readonly registry: AgentRegistry
  private readonly artifacts: ArtifactIndex | undefined
  private readonly isPaused: () => boolean
  private readonly batching: Required<ReportBatching> | undefined
  /** Per coordinator: when its gathering ends, and when its batches went out. */
  private readonly batches = new Map<string, ReportBatch>()
  /** Reports that finish the last work their coordinator had out (see {@link ALL_DONE_NOTE}). */
  private readonly lastReports = new Set<string>()
  /** Envelopes whose state this process already applied. */
  private readonly stated = new Set<string>()
  private readonly attached = new Set<string>()
  /** 子 Thread 最近一次发给父 Agent 的回报正文，用来避免重复补发。 */
  private readonly reported = new Map<string, string>()
  private known = new Map<string, ThreadRecord>()
  private readonly quietReports: (thread: ThreadRecord) => QuietReports
  private dirty = false
  private running: Promise<void> | undefined
  private statusTail: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private sweeper: ReturnType<typeof setInterval> | undefined
  private disposed = false
  /** Work started outside the scan chain; dispose waits for it so nothing writes after the scope is gone. */
  private readonly inFlight = new Set<Promise<unknown>>()

  constructor(private readonly ctx: Context, config: ProjectLoopConfig) {
    if (!config?.projectId || typeof config.projectId !== 'string') {
      throw new Error('project-loop requires a projectId')
    }
    const box = ctx.get('box', false)
    const threads = ctx.get('threads', false)
    const registry = ctx.get('agents', false)
    if (!box || !threads || !registry) {
      throw new Error('project-loop requires box, threads and the live Agent registry')
    }
    this.projectId = config.projectId
    this.isPaused = config.isPaused ?? (() => false)
    this.batching = config.batch === false ? undefined : { ...DEFAULT_REPORT_BATCHING, ...config.batch }
    this.quietReports = config.quietReports ?? (() => false)
    this.box = box
    this.threads = threads
    this.registry = registry
    this.artifacts = ctx.get('blackboard', false)
  }

  /** 挂上事件面并做第一次扫描。 */
  start(options: { recover?: boolean; sweepIntervalMs?: number } = {}): void {
    this.ctx.on('box/sent', (event: { envelope: BoxEnvelope }) => {
      // 回报的正文在这里就记下来：`send` 发生在子 Agent 的 turn 里，比 turn 结束早。
      if (TERMINAL_KINDS[event.envelope.kind] && event.envelope.sender.kind === 'agent') {
        this.reported.set(event.envelope.sender.id, event.envelope.text.trim())
      }
      this.schedule()
    })
    this.ctx.on('thread/spawned', (event: { thread: ThreadRecord }) => {
      this.known.set(event.thread.id, event.thread)
      this.schedule()
    })
    this.ctx.on('agent/created', (event: { id: string; agent: LiveAgent }) => {
      this.attach(event.id, event.agent)
    })
    this.ctx.on('agent/status', (event: { id: string; status: 'idle' | 'running' }) => {
      // Every Run already queues working from its durable turn/start. Do not
      // enqueue a second write that can race with the approval waiting state.
      if (event.status !== 'idle') return
      this.queueStatus(event.id, event.status)
      // Reports held while the coordinator ran can go now.
      if (this.batches.has(event.id)) this.schedule()
    })
    this.ctx.on('project/resumed', (event: { projectId: string }) => {
      if (event.projectId !== this.projectId) return
      // Threads a crash cut off while the Project was paused continue now.
      this.track(this.recoverInterrupted().catch(error => this.fail(error)))
      this.schedule()
    })
    for (const agent of this.registry.list()) this.attach(agent.id, agent)

    const interval = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
    if (interval > 0) {
      this.sweeper = setInterval(() => this.schedule(), interval)
      this.sweeper.unref?.()
    }
    if (options.recover !== false) this.track(this.recover().catch(error => this.fail(error)))
    this.schedule()
  }

  /** 重投未确认的消息，并补发所有没来得及发布的回复。 */
  async recover(): Promise<void> {
    await this.refresh()
    for (const thread of this.known.values()) {
      await this.publishThread(thread.id).catch(error => this.fail(error))
      const events = await this.readSession(thread.id)
      const latest = [...events].reverse().find(event => event.type === 'turn/start' || event.type === 'turn/end')
      if (latest?.type === 'turn/end') {
        await this.queueTurnEnd(thread.id, latest, true)
      }
    }
    await this.recoverInterrupted()
    this.schedule()
  }

  /**
   * A Thread whose Run a crash cut off still reads `working`, and its parent
   * would wait for a report that never comes. Continue it when nothing it did
   * may need checking; otherwise mark it blocked and tell its parent.
   */
  private async recoverInterrupted(): Promise<void> {
    if (this.isPaused()) return
    for (const thread of [...this.known.values()]) {
      if (this.disposed) return
      if (thread.state !== 'working' || this.registry.get(thread.id)?.status === 'running') continue
      const interrupted = findInterruptedTurn(await this.readSession(thread.id))
      if (!interrupted) continue
      await this.recoverThread(thread, interrupted).catch(error => this.fail(error))
    }
  }

  private async recoverThread(thread: ThreadRecord, interrupted: InterruptedTurn): Promise<void> {
    if (interrupted.safe) {
      await recoverInterruptedTurn(await this.threads.activate(thread.id))
      return
    }
    const text = `Stopped when the app closed. ${interrupted.uncertainCalls.join(', ')} may already have taken effect; send a message to continue once its result is checked.`
    await this.setStateSafely(thread.id, 'blocked', text)
    if (!thread.parentId) return
    const recipient = { kind: 'agent' as const, id: thread.parentId }
    const messageId = publishedMessageId(this.projectId, thread.id, `recovery ${interrupted.endId}`)
    if (await this.box.delivery(messageId, recipient)) return
    await this.box.send({
      sender: { kind: 'agent', id: thread.id }, recipients: [recipient],
      placement: { kind: 'thread', threadId: thread.id }, kind: 'blocked', text, messageId,
    })
  }

  /** Stop, then wait for the scan, status writes and publishing under way. */
  async dispose(): Promise<void> {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    if (this.sweeper) clearInterval(this.sweeper)
    for (const batch of this.batches.values()) if (batch.timer) clearTimeout(batch.timer)
    this.batches.clear()
    this.timer = undefined
    this.sweeper = undefined
    while (this.running || this.inFlight.size) {
      await Promise.allSettled([this.running, this.statusTail, ...this.inFlight])
    }
    await this.statusTail.catch(() => undefined)
  }

  private track(work: Promise<unknown>): void {
    const settled = work.catch(() => undefined)
    this.inFlight.add(settled)
    void settled.finally(() => this.inFlight.delete(settled))
  }

  /** 把某个 Agent 的 Session 事件接到发布路径上；随该 Agent 的作用域一起卸载。 */
  private attach(agentId: string, agent: LiveAgent): void {
    if (this.attached.has(agentId)) return
    this.attached.add(agentId)
    agent.ctx.on('session/event', (event: SessionEvent) => {
      if (event.type === 'turn/start') {
        this.reported.delete(agentId)
        this.queueStatus(agentId, 'running')
      }
      if (event.type === 'turn/end') this.track(this.queueTurnEnd(agentId, event))
      this.track(this.onSessionEvent(agentId, event).catch(error => this.fail(error)))
    })
  }

  private async onSessionEvent(agentId: string, event: SessionEvent): Promise<void> {
    if (!this.known.has(agentId) || !isReply(event)) return
    const history = await this.readSession(agentId)
    await this.publish(agentId, history, [event])
  }

  /** 一次投递扫描；同一时刻只有一条扫描链在跑，期间的新事件排到链尾。 */
  private schedule(): void {
    if (this.disposed) return
    this.dirty = true
    if (this.timer || this.running) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.drain()
    }, 0)
    this.timer.unref?.()
  }

  private async drain(): Promise<void> {
    if (this.disposed || this.running) return
    const task = this.scan()
    this.running = task
    try {
      await task
    } catch (error) {
      this.fail(error)
    } finally {
      this.running = undefined
      if (this.dirty && !this.disposed) this.schedule()
    }
  }

  private async scan(): Promise<void> {
    while (this.dirty && !this.disposed) {
      this.dirty = false
      await this.refresh()
      for (const id of [...this.known.keys()]) {
        if (this.disposed) return
        await this.deliver(id).catch(error => this.fail(error))
      }
    }
  }

  private async refresh(): Promise<void> {
    const records = await this.threads.list()
    this.known = new Map(records.map(record => [record.id, record]))
    for (const agent of this.registry.list()) {
      if (this.known.has(agent.id)) this.attach(agent.id, agent)
    }
  }

  /** 把还欠这个 Thread 的信封送进它的 inbox，准入并冲刷之后才确认。 */
  private async deliver(threadId: string): Promise<void> {
    if (this.isPaused()) return
    const recipient = { kind: 'agent' as const, id: threadId }
    const pending = await this.box.inbox(recipient)
    if (!pending.length || this.isPaused()) return
    const agent = await this.threads.activate(threadId)
    // The coordinator: a report that ends the last running work starts a turn.
    if (this.known.get(threadId)?.parentId === undefined) {
      for (const envelope of pending) {
        if (await this.endsAllWork(threadId, envelope)) this.lastReports.add(envelope.messageId)
        else this.lastReports.delete(envelope.messageId)
      }
    }
    if (!this.batching || this.known.get(threadId)?.parentId !== undefined) {
      for (const envelope of pending) {
        if (this.disposed || this.isPaused()) return
        await this.deliverGroup(agent, threadId, [envelope])
      }
      return
    }
    // Reports that would start or steer a turn wait in a batch.
    let batch = pending.filter(envelope => this.batchable(threadId, envelope))
    for (const envelope of pending) {
      if (this.disposed || this.isPaused()) return
      if (batch.includes(envelope)) continue
      // A message from the user starting a turn takes the waiting reports along,
      // so the user gets one answer instead of two turns.
      const joins = batch.length > 0 && agent.status !== 'running' && envelope.sender.kind === 'user'
        && !envelope.interrupt && !this.wouldInject(threadId, envelope)
      await this.deliverGroup(agent, threadId, joins ? [envelope, ...batch] : [envelope])
      if (joins) batch = []
      // The user is here: reports go back to the base gathering.
      if (envelope.sender.kind === 'user' && envelope.kind === 'user-message') this.resetBatch(threadId)
    }
    if (!batch.length) return
    // A held report still sets its sender's state now: the Board must not wait for the batch.
    for (const envelope of batch) await this.applyStateOnce(threadId, envelope)
    if (this.disposed || this.isPaused()) return
    await this.releaseBatch(agent, threadId, batch)
  }

  /** A report for the coordinator that would start or steer its turn. */
  private batchable(threadId: string, envelope: BoxEnvelope): boolean {
    return envelope.sender.kind === 'agent' && !envelope.interrupt && !this.wouldInject(threadId, envelope)
  }

  /** Reports the coordinator only keeps in context, without a turn. */
  private wouldInject(threadId: string, envelope: BoxEnvelope): boolean {
    // A report the coordinator asked to be woken by (its next step depends on
    // it), or the one that ends all its running work, starts a turn; every
    // other report only joins its context.
    if (this.known.get(threadId)?.parentId !== undefined) return false
    const sender = envelope.sender.kind === 'agent' ? this.known.get(envelope.sender.id) : undefined
    // A request (a tool approval the thread waits on) still needs the coordinator to act.
    if (sender?.parentId === threadId && envelope.kind !== 'request' && this.quietReports(sender)) return true
    return QUIET_FOR_COORDINATOR.has(envelope.kind)
      && !this.lastReports.has(envelope.messageId)
      && !(envelope.kind === 'complete' && envelope.sender.kind === 'agent'
        && this.known.get(envelope.sender.id)?.onReport !== undefined)
  }

  /**
   * Whether this report to the coordinator finishes the last work it had out:
   * a thread's completion of work its parent handed it (not a reply to the
   * user chatting inside that thread), with no other child still working or
   * waiting. Earlier reports in the same wave stay quiet; this one wakes it.
   */
  private async endsAllWork(threadId: string, envelope: BoxEnvelope): Promise<boolean> {
    if (envelope.kind !== 'complete' || envelope.sender.kind !== 'agent') return false
    const senderId = envelope.sender.id
    const sender = this.known.get(senderId)
    if (sender?.parentId !== threadId || this.quietReports(sender)) return false
    const others = [...this.known.values()].filter(record => record.parentId === threadId && record.id !== senderId && !this.quietReports(record))
    if (others.some(record => RUNNING_STATES.has(record.state))) return false
    // Work handed out but not yet started still counts as running.
    for (const record of others) {
      if ((await this.box.inbox({ kind: 'agent', id: record.id })).length) return false
    }
    if (!envelope.causationId) return true
    const cause = (await this.box.timeline()).find(entry => entry.messageId === envelope.causationId)
    return cause?.sender.kind !== 'user'
  }

  /** The user took the waiting reports along: start over from the base gathering. */
  private resetBatch(threadId: string): void {
    const batch = this.batches.get(threadId)
    if (!batch) return
    if (batch.timer) clearTimeout(batch.timer)
    batch.timer = undefined
    batch.ready = false
    batch.gatherMs = this.batching?.gatherMs ?? 0
    batch.sentAt = undefined
  }

  /**
   * Hold, then gather: nothing enters a running coordinator turn; once it is
   * idle the batch gathers (not restarted by later reports, so a stream cannot
   * starve it), then goes in as one turn. Every report arrives; a busy spell
   * only makes batches fewer and larger. The gathering adapts: it doubles
   * after a batch the coordinator settled without the user, and a request
   * (a thread paused on a decision) never waits longer than the base time.
   */
  private async releaseBatch(agent: LiveAgent, threadId: string, envelopes: BoxEnvelope[]): Promise<void> {
    const timing = this.batching
    if (!timing || agent.status === 'running') return
    const batch = this.batchOf(threadId)
    if (batch.timer) return
    if (!batch.ready) {
      if (batch.sentAt !== undefined) {
        batch.gatherMs = await this.spokeSince(threadId, batch.sentAt)
          ? timing.gatherMs
          : Math.min(timing.maxGatherMs, batch.gatherMs * 2)
        batch.sentAt = undefined
      }
      // A thread paused on a decision, or the end of all running work, does not wait long.
      const urgent = envelopes.some(envelope => envelope.kind === 'request' || this.lastReports.has(envelope.messageId))
      this.wakeLater(batch, urgent ? timing.gatherMs : batch.gatherMs)
      return
    }
    batch.ready = false
    batch.sentAt = Date.now()
    await this.deliverGroup(agent, threadId, envelopes)
  }

  private batchOf(threadId: string): ReportBatch {
    let batch = this.batches.get(threadId)
    if (!batch) {
      batch = { timer: undefined, ready: false, gatherMs: this.batching?.gatherMs ?? 0, sentAt: undefined }
      this.batches.set(threadId, batch)
    }
    return batch
  }

  /** Whether the coordinator said anything in the main room since then. */
  private async spokeSince(threadId: string, since: number): Promise<boolean> {
    return (await this.box.timeline()).some(entry => entry.sender.kind === 'agent' && entry.sender.id === threadId
      && entry.placement.kind === 'main' && entry.createdAt >= since)
  }

  private wakeLater(batch: ReportBatch, ms: number): void {
    batch.timer = setTimeout(() => {
      batch.timer = undefined
      batch.ready = true
      this.schedule()
    }, Math.max(0, ms))
    batch.timer.unref?.()
  }

  /**
   * Admit some envelopes as one input: one turn for all of them, each its own
   * message so the duplicate check and the acknowledgements stay per envelope.
   */
  private async deliverGroup(agent: LiveAgent, threadId: string, envelopes: readonly BoxEnvelope[]): Promise<void> {
    const recipient = { kind: 'agent' as const, id: threadId }
    const messages: { role: 'user'; name: string; content: string }[] = []
    let mode: 'interrupt' | 'inject' | 'steer' | 'followup' | undefined
    for (const envelope of envelopes) {
      if (this.disposed || this.isPaused()) return
      const events = await agent.session.read()
      if (this.disposed || this.isPaused()) return
      // A thread its extension keeps unread reaches the coordinator's state only, never its context.
      const sender = envelope.sender.kind === 'agent' ? this.known.get(envelope.sender.id) : undefined
      const unread = this.known.get(threadId)?.parentId === undefined && sender?.parentId === threadId
        && envelope.kind !== 'request' && this.quietReports(sender) === 'unread'
      const isNew = !unread && !admitted(events, envelope.messageId)
      // 先把信封读出来的状态落定，再唤醒收件方。反过来的话，收件方可能在唤醒之后
      // 立刻跑完并回到 idle，随后到达的「开始工作」会把 idle 覆盖掉。
      await this.applyStateOnce(threadId, envelope)
      if (this.disposed || this.isPaused()) return
      if (!isNew) continue
      const source = envelope.causationId && envelope.sender.kind === 'user'
        ? (await this.box.timeline()).find(entry => entry.messageId === envelope.causationId)
        : undefined
      const planned = envelope.kind === 'complete' && envelope.sender.kind === 'agent'
        ? this.known.get(envelope.sender.id)?.onReport
        : undefined
      // Work handed to a thread ends with a reminder of how to report: the brief's
      // own wording ("report the exact command and its output") otherwise wins.
      const briefed = envelope.kind === 'dispatch' && this.known.get(threadId)?.parentId !== undefined
      const last = this.lastReports.has(envelope.messageId)
      const shown = planned
        ? { ...envelope, text: `${envelope.text}\n\n[Your planned next step: ${planned}]${last ? `\n${ALL_DONE_NOTE}` : ''}` }
        : last
          ? { ...envelope, text: `${envelope.text}\n\n${ALL_DONE_NOTE}` }
          : briefed
          ? { ...envelope, text: `${envelope.text}\n\n${REPORT_REMINDER}` }
          : envelope
      messages.push({
        role: 'user',
        name: boxMessageName(envelope.messageId),
        content: renderEnvelope(shown, { label: id => this.known.get(id)?.label, source, reader: threadId }),
      })
      // The first envelope decides how the group enters: the rest ride along.
      mode ??= envelope.interrupt && envelope.sender.kind === 'user'
        && (envelope.kind === 'user-message' || envelope.kind === 'user-thread')
        ? 'interrupt'
        : this.wouldInject(threadId, envelope) ? 'inject' : agent.status === 'running' ? 'steer' : 'followup'
    }
    if (this.disposed || this.isPaused()) return
    if (messages.length && mode) {
      const input = { messages }
      if (mode === 'interrupt') await agent.interrupt(input)
      else if (mode === 'inject') await agent.inject(input)
      else if (mode === 'steer') await agent.steer(input)
      else await agent.followup(input)
      await agent.session.flush()
    }
    for (const envelope of envelopes) {
      await this.box.markDelivered(envelope.messageId, recipient)
      await this.box.ack(envelope.messageId, recipient)
      this.stated.delete(envelope.messageId)
      this.lastReports.delete(envelope.messageId)
    }
  }

  /**
   * Apply an envelope's state once per process: a report held in a batch sets
   * its state when it arrives, and its later delivery must not overwrite a
   * newer state with it.
   */
  private async applyStateOnce(threadId: string, envelope: BoxEnvelope): Promise<void> {
    if (this.stated.has(envelope.messageId)) return
    const stateTask = this.statusTail.then(() => {
      if (!this.disposed && !this.isPaused()) return this.applyEnvelopeState(threadId, envelope)
    })
    this.statusTail = stateTask.then(() => undefined, error => this.fail(error))
    await stateTask
    if (!this.disposed && !this.isPaused()) this.stated.add(envelope.messageId)
  }

  /**
   * 信封决定 Thread 状态：派工说的是收件方开始工作，回报说的是发送方自己的结论。
   * 状态由 Project Loop 从消息类型读出，不要求模型额外上报。
   */
  private async applyEnvelopeState(threadId: string, envelope: BoxEnvelope): Promise<void> {
    if (envelope.kind === 'dispatch') {
      await this.setStateSafely(threadId, 'working')
      return
    }
    const state = TERMINAL_KINDS[envelope.kind]
    if (!state || envelope.sender.kind !== 'agent') return
    // Automatic reports already applied their Run's outcome. A delayed
    // delivery must not overwrite a newer Run that has since started.
    if (envelope.kind === 'failed' || envelope.kind === 'complete') {
      const history = await this.readSession(envelope.sender.id)
      if (history.some(event => (envelope.kind === 'failed' ? event.type === 'turn/end' : isReply(event))
        && envelope.messageId === publishedMessageId(this.projectId, envelope.sender.id,
          `${envelope.kind === 'failed' ? 'failure' : 'report'} ${event.id}`))) return
    }
    // The approval broker owns both ends of its waiting state transition.
    // Reapplying it here would race with cancellation while Box delivers.
    if (envelope.kind === 'request') {
      const history = await this.readSession(envelope.sender.id)
      if (history.some(event => event.type === 'meta'
        && event.payload.kind === 'approval/delegation'
        && event.payload.requestId === envelope.messageId)) return
    }
    await this.setStateSafely(envelope.sender.id, state, envelope.text)
  }

  private async setStateSafely(
    threadId: string,
    state: ThreadRecord['state'],
    detail?: string,
  ): Promise<void> {
    if (!this.known.has(threadId)) return
    try {
      const record = await this.threads.setState(threadId, state, detail)
      this.known.set(threadId, record)
    } catch (error) {
      this.fail(error)
    }
  }

  /**
   * 状态转移按到达顺序处理。`running` 与 `idle` 是一对异步事件，交错处理会让
   * 「跑完了」先于「开始跑了」落库，于是 idle 被当成过期结论丢掉。
   */
  private queueStatus(agentId: string, status: 'idle' | 'running'): void {
    const task = this.statusTail.then(() => this.onStatus(agentId, status))
    this.statusTail = task.then(() => undefined, error => this.fail(error))
  }

  private async onStatus(agentId: string, status: 'idle' | 'running'): Promise<void> {
    if (!this.known.has(agentId)) return
    // 读当前事实而不是缓存：缓存在这条链之外还可能被投递路径改写。
    const record = await this.threads.get(agentId)
    if (!record) return
    if (status === 'running') {
      await this.setStateSafely(agentId, 'working')
      return
    }
    // 空闲只把「正在跑」收回成「空闲」；`waiting` / `blocked` 这类结论由信封决定，
    // 不因为一轮跑完就被抹掉。
    if (record.state !== 'working') return
    await this.setStateSafely(agentId, 'idle')
  }

  private queueTurnEnd(agentId: string, end: Extract<SessionEvent, { type: 'turn/end' }>, recovering = false): Promise<void> {
    const task = this.statusTail.then(() => this.onTurnEnd(agentId, end, recovering))
    this.statusTail = task.then(() => undefined, error => this.fail(error))
    return this.statusTail
  }

  private async onTurnEnd(agentId: string, end: Extract<SessionEvent, { type: 'turn/end' }>, recovering: boolean): Promise<void> {
    if (this.disposed || !this.known.has(agentId)) return
    const history = await this.readSession(agentId)
    const index = history.findIndex(event => event.id === end.id)
    if (index < 0) return
    const events = history.slice(0, index + 1)
    const reason = end.payload.reason
    const current = await this.threads.get(agentId)
    // Recovery republishes missing outcomes, but a later human Resolve/Reopen
    // decision is authoritative even when no failure envelope was sent yet.
    const latest = !history.slice(index + 1).some(event => event.type === 'turn/start')
      && (!recovering || current?.state === 'working'
        || (current !== undefined && current.state !== 'resolved' && current.updatedAt < end.ts))
    if (reason?.kind === 'aborted' || end.payload.finishReason === 'cancelled' || end.payload.cancelCause) return
    if (reason?.kind === 'error' || end.payload.finishReason === 'error') {
      const text = reason?.kind === 'error' ? reason.error.message : end.payload.error?.message ?? 'Agent Run failed.'
      if (latest) {
        await this.setStateSafely(agentId, 'failed', text)
      }
      const record = this.known.get(agentId)
      if (!record?.parentId) return
      const recipient = { kind: 'agent' as const, id: record.parentId }
      const messageId = publishedMessageId(this.projectId, agentId, `failure ${end.id}`)
      if (await this.box.delivery(messageId, recipient)) return
      const causationId = lastInboundMessageId(events)
      await this.box.send({
        sender: { kind: 'agent', id: agentId }, recipients: [recipient],
        placement: { kind: 'thread', threadId: agentId }, kind: 'failed', text,
        messageId, createdAt: end.ts, ...(causationId ? { causationId } : {}),
      })
      return
    }
    if (reason ? reason.kind !== 'completed' : end.payload.finishReason !== 'stop') return
    const record = await this.threads.get(agentId)
    if (record?.state === 'working' || record?.state === 'idle') {
      await this.reportTurnEnd(agentId, events, latest)
    }
  }

  /**
   * 一轮跑完之后父 Agent 要能自动继续：子 Thread 自己没回报过时，Project Loop 用这轮的
   * 结论补一条 `complete` 给直接父 Agent。已经作为回报发出去的正文不重复补。
   *
   * 补发消息的 ID 由「这一轮的回复事件」派生，因此同一轮重复触发只会命中同一个信封。
   */
  private async reportTurnEnd(agentId: string, events: readonly SessionEvent[], latest: boolean): Promise<void> {
    const record = this.known.get(agentId)
    if (!record?.parentId) return
    const start = events.findLastIndex(event => event.type === 'turn/start')
    const reply = [...events.slice(start + 1)].reverse().find(isReply)
    if (!reply) return
    const text = reply.payload.content.trim()
    if (this.reported.get(agentId) === text) return
    if (latest) await this.setStateSafely(agentId, 'done', text)
    const completion = latest ? await this.threads.get(agentId) : undefined
    const blocked = completion?.state === 'blocked'
    const recipient = { kind: 'agent' as const, id: record.parentId }
    const messageId = publishedMessageId(this.projectId, agentId, `report ${reply.id}`)
    if (await this.box.delivery(messageId, recipient)) return
    const causationId = lastInboundMessageId(events)
    const refs = await this.turnArtifacts(agentId, events, reply)
    await this.box.send({
      sender: { kind: 'agent', id: agentId },
      recipients: [recipient],
      placement: { kind: 'thread', threadId: agentId },
      kind: blocked ? 'blocked' : 'complete',
      text: blocked ? completion.detail ?? 'Delivery is blocked.' : text,
      refs,
      messageId,
      ...(causationId ? { causationId } : {}),
      createdAt: reply.ts,
    })
  }

  private async publishThread(threadId: string): Promise<void> {
    if (!this.known.has(threadId)) return
    const events = await this.readSession(threadId)
    const start = await this.firstUnpublished(threadId, events)
    if (start >= events.length) return
    await this.publish(threadId, events, events.slice(start))
  }

  /** 把 `slice` 里尚未发布过的回复发到 Box；`history` 用来定位因果引用。 */
  private async publish(
    agentId: string,
    history: readonly SessionEvent[],
    slice: readonly SessionEvent[],
  ): Promise<void> {
    const record = this.known.get(agentId)
    if (!record) return
    const placement: BoxEnvelope['placement'] = record.parentId === undefined
      ? { kind: 'main' }
      : { kind: 'thread', threadId: agentId }
    const causationId = lastInboundMessageId(history)
    let spoken: Set<string> | undefined
    for (const event of slice) {
      if (!isReply(event)) continue
      const messageId = publishedMessageId(this.projectId, agentId, event.id)
      if (await this.box.delivery(messageId, USER_ADDRESS)) continue
      // A turn only the user started is answered in place. Otherwise the final
      // answer is a report for the parent: what the user should read, the Agent
      // sends on purpose, briefly (send_project_message). For the coordinator only
      // main-room messages count; for a thread, the user's messages in it.
      const userKind = record.parentId === undefined ? 'user-message' : 'user-thread'
      spoken ??= new Set((await this.box.timeline())
        .filter(entry => entry.sender.kind === 'user' && entry.kind === userKind)
        .map(entry => entry.messageId))
      const said = spoken
      if (!userTurn(history, event.id, id => said.has(id))) continue
      const refs = await this.turnArtifacts(agentId, history, event)
      await this.box.send({
        sender: { kind: 'agent', id: agentId },
        recipients: [USER_ADDRESS],
        placement,
        kind: 'agent-reply',
        text: event.payload.content,
        refs,
        messageId,
        ...(causationId ? { causationId } : {}),
        createdAt: event.ts,
      })
    }
  }

  /**
   * 这条回复带上的产物：该 Agent 在上一条回复之后、这条回复之前发布的产物。
   *
   * 产物是卡片而不是贴进正文的内容：它挂在产生它的那条回复下面，同时留在 Library 里。
   * 时间窗只由 Session 与 Blackboard 两份事实决定，重新发布时得到同一组引用。
   */
  private async turnArtifacts(
    agentId: string,
    history: readonly SessionEvent[],
    reply: SessionEvent,
  ): Promise<ArtifactRef[]> {
    if (!this.artifacts) return []
    const index = history.findIndex(event => event.id === reply.id)
    let since = Number.NEGATIVE_INFINITY
    for (let i = (index < 0 ? history.length : index) - 1; i >= 0; i -= 1) {
      const event = history[i]!
      if (isReply(event)) {
        since = event.ts
        break
      }
    }
    const facts = await this.artifacts.list('artifact')
    const revisions = await Promise.all(facts.filter(fact => fact.author === agentId)
      .map(async fact => (await this.artifacts!.history('artifact', fact.id))
        .findLast(version => version.updatedAt <= reply.ts)))
    return revisions
      .filter((fact): fact is IndexedArtifact => fact !== undefined && !fact.deleted && fact.updatedAt > since)
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .flatMap(fact => {
        const ref = artifactRef(fact.data)
        return ref ? [{ ...ref, artifactId: fact.id }] : []
      })
  }

  /**
   * 从尾部往回找第一条还没发布的回复：回复是按顺序发布的，所以它之后的部分就是欠发的
   * 那一段。这比重扫整份 Session 便宜，也让恢复的开销随「欠发的量」增长。
   */
  private async firstUnpublished(
    threadId: string,
    events: readonly SessionEvent[],
  ): Promise<number> {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!
      if (!isReply(event)) continue
      const messageId = publishedMessageId(this.projectId, threadId, event.id)
      if (await this.box.delivery(messageId, USER_ADDRESS)) return index + 1
    }
    return 0
  }

  /**
   * 读某个 Thread 的 Session。
   *
   * 先确认文件存在再打开：`SessionLog` 第一次读不存在的文件时会把它建出来，于是「读过
   * 一次」会在磁盘上留下一个没有 Agent 身份的假 Session。
   */
  private async readSession(threadId: string): Promise<readonly SessionEvent[]> {
    const live = this.registry.get(threadId)
    if (live) return await live.session.read()
    const target = this.threads.sessionLog(threadId)
    if (typeof target === 'string' && !await fileExists(target)) return []
    let log: SessionLog | undefined
    try {
      log = typeof target === 'string' ? new SessionLog(target) : SessionLog.readOnly(target)
      await log.init()
      return await log.read()
    } catch {
      return []
    } finally {
      await log?.close().catch(() => undefined)
    }
  }

  private fail(error: unknown): void {
    try {
      this.ctx.emit('project-loop/error', { projectId: this.projectId, error })
    } catch {
      // 观察者失败不能反过来打断循环。
    }
  }
}

export const projectLoop: Plugin = {
  name: 'project-loop',
  inject: ['box', 'threads', 'agents'],
  apply(ctx: Context, config: ProjectLoopConfig): void {
    const runtime = new ProjectLoopRuntime(ctx, config)
    ctx.fiber.effect(() => () => runtime.dispose(), 'dispose project loop')
    runtime.start({
      ...(config.recover !== undefined ? { recover: config.recover } : {}),
      ...(config.sweepIntervalMs !== undefined ? { sweepIntervalMs: config.sweepIntervalMs } : {}),
    })
  },
}
