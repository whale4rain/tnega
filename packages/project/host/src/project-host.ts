import { installBuiltinSkills } from '@tnega/coding-agent'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { agents, continuationNudge, type AgentRegistry, type LiveAgent, type LLMAdapter } from '@tnega/agent'
import { artifactLocal } from '@tnega/artifact-local'
import type { ArtifactStore } from '@tnega/artifact-store'
import { blackboardLocal } from '@tnega/blackboard-local'
import type { BlackboardService, FactRecord } from '@tnega/blackboard'
import {
  USER_ADDRESS,
  agentAddress,
  type BoxEnvelope,
  type BoxReaction,
  type BoxService,
} from '@tnega/box'
import { boxBlackboard } from '@tnega/box-blackboard'
import { Context } from '@tnega/core'
import { runSummary } from '@tnega/run-summary'
import type { PtcRuntimeQuickjsConfig } from '@tnega/ptc-runtime-quickjs'
import { projectSessionRoot, resolveTnegaHome, workspaceProjectStateRoot, workspaceStateDir, workspaceStorageKey } from '@tnega/home'
import { toolPtc } from '@tnega/tool-ptc'
import { jobsLocal } from '@tnega/jobs-local'
import { toolJobs } from '@tnega/tool-jobs'
import { ApprovalBroker, mountApprovalReview, mountThreadApprovals, permissionGuard, reviewAutomaticApproval, type PermissionMode } from '@tnega/approval-host'
import { ptcCapability, runtimeCapabilities, type SandboxNetworkSource } from '@tnega/runtime'
import type { SystemConfig } from '@tnega/config'
import { projectLoop, type QuietReports, type SettleRule } from '@tnega/project-loop'
import { loopGuard } from '@tnega/loop-guard'
import { projectLocal } from '@tnega/project-local'
import type { ProjectKind, ProjectRecord, ProjectsService } from '@tnega/project'
import { SessionLog, foldUsage, type SessionBackend, type SessionEvent } from '@tnega/session'
import type { SessionStore } from '@tnega/session-store'
import type { EffectService } from '@tnega/effects'
import { RoutineRunner, registerRoutineTools, type RoutineData } from '@tnega/project-routines'
import { ROUTINE_SCHEDULE, RUN_WAKE, routineScheduleKey } from './routine-wakes.js'
import { foldApprovalMode } from '@tnega/approval-review'

/** How many of the user's latest room messages a thread's reviewer reads as authorization. */
const ROOM_EVIDENCE_MESSAGES = 8
import { COORDINATOR_SYSTEM_PROMPT, THREAD_SYSTEM_PROMPT, threadLocal } from '@tnega/thread-local'
import { DEFAULT_THREAD_LIMITS, type ThreadRecord, type ThreadService } from '@tnega/thread'
import { toolBlackboard } from '@tnega/tool-blackboard'
import type { MemoryFolder } from '@tnega/memory'
import { blackboardMemoryFolder } from '@tnega/memory-blackboard'
import { AttentionError, type UserDecision } from '@tnega/attention'
import { attentionBlackboard } from '@tnega/attention-blackboard'
import { toolAttention } from '@tnega/tool-attention'
import { toolBox } from '@tnega/tool-box'
import { toolThread } from '@tnega/tool-thread'
import type { ToolsService } from '@tnega/tools'
import type { BuiltinToolsConfig, MachineSpec } from '@tnega/runtime'
import { limitUnattendedTurns, type UnattendedLimits } from './unattended-limits.js'
import { describeToolCall } from './project-activity.js'
import { mountProjectMemory } from '@tnega/project-memory'
import { ProjectWorktrees, PullRequestStates, discardThreadWorktrees, threadBranch, threadClonesRoot, type ProjectGitCommand, type PullRequestForge, gitResourceData, gitResourceId, trackGitOutcomes, type ProjectPullRequest, type PullRequestLookup } from '@tnega/project-worktrees'
import { projectClock } from './clock.js'
import { projectAgentRole, projectToolGuard, scopeAgentTools, type ProjectAgentRole } from './project-tool-scope.js'

export interface ProjectHostOptions {
  ptcRuntime?: PtcRuntimeQuickjsConfig
  systemConfig?: SystemConfig
  /** Tools operate in this workspace; Project runtime state is stored in Tnega home. */
  workspace: string
  llm: LLMAdapter
  contextWindow?: number
  /** Project 授权：所有 Thread 的上限。 */
  permission: PermissionMode
  /** Commands always run in the sandbox: no `bypass`, no escalation (a server member's workspace). */
  sandboxRequired?: boolean
  /** 沙箱命令的网络（允许 / 拒绝的域名）；缺席即不限制。 */
  sandboxNetwork?: SandboxNetworkSource
  approvals: ApprovalBroker
  /** 传给 Thread 的内置工具配置；`false` 表示不挂文件与 shell 工具。 */
  builtinTools?: BuiltinToolsConfig | false
  maxDepth?: number
  maxChildren?: number
  /** Where pull requests stand now; defaults to asking the GitHub CLI. */
  pullRequestLookup?: PullRequestLookup
  /** Where threads open and check their pull requests; defaults to `gh` where the checkout is. */
  pullRequestForge?: PullRequestForge
  /**
   * Keep each Thread's Session in this store (Postgres on a server) instead of
   * a JSONL file under the tnega home. A project's threads are one store
   * workspace of their own, {@link projectThreadWorkspace}, so they stay out of
   * the folder's Session list.
   */
  threadSessions?: SessionStore
  /**
   * A server's control loop. With it, routines are mirrored into its schedule
   * and run from there (see {@link projectRoutineWakes}), with no window open;
   * without it they tick while the project is mounted in this process.
   */
  effects?: EffectService
  /**
   * A box for each Project thread (a server that runs boxes): the thread's
   * files, commands and processes are in its own box, which pauses while the
   * thread waits. The coordinator stays on the host; it routes work.
   */
  threadMachines?: ThreadMachines
  /** Limits for turns nobody watches; a server sets them. */
  unattended?: UnattendedLimits
  /** The workspace owner's user memory when a server keeps it (a member's own rows). */
  userMemory?: MemoryFolder
  /**
   * Unmount a project after this long with nobody watching it, no Agent
   * running, no approval waiting and nothing queued for its threads (v2
   * server MVP §4.7: the in-memory runtime unloads when idle). The next
   * request or wake mounts it again. Unset keeps projects mounted.
   */
  idleUnmountMs?: number
  /**
   * Plugins mounted into every project scope, after its tools and before its
   * loop starts (a server extension such as Virga's Desk mounts its tools this way). They
   * decide from the record whether the project is theirs.
   */
  extensions?: readonly ProjectExtension[]
}

/**
 * A plugin of a project scope. Its registrations belong to the project's
 * Fiber and go when the project unmounts. Threads see the tools it registers;
 * the coordinator sees only those it names in `coordinatorTools`.
 */
export interface ProjectExtension {
  name: string
  coordinatorTools?: readonly string[]
  /**
   * Whether a successful coordinator tool call settles one input of its turn
   * (see `SettleRule` in `@tnega/project-loop`): the turn's closing words
   * then stay out of the main conversation.
   */
  settles?: SettleRule
  /**
   * Words this extension adds to the system prompts of the projects it owns,
   * after the host's own: `coordinator` for the coordinator, `thread` for
   * every thread. Read when a project mounts; `undefined` adds nothing.
   */
  instructions?(record: ProjectRecord): ProjectInstructions | undefined
  /**
   * Threads of the projects it owns whose reports (all but approval
   * requests) never wake the coordinator (see `quietReports` in
   * `@tnega/project-loop`): their results reach the person through the
   * extension's own screen. `unread` also keeps them out of the
   * coordinator's context.
   */
  quietReports?(record: ProjectRecord, thread: ThreadRecord): QuietReports
  /**
   * Tools that an agent of the projects it owns never sees or calls: the
   * coordinator (`thread.parentId` unset) when the extension routes work its
   * own way, or a thread whose results go elsewhere and has no use for the
   * coordination tools (a smaller request for each step).
   */
  hiddenTools?(record: ProjectRecord, thread: ThreadRecord): readonly string[] | undefined
  /**
   * A folder inside the project's workspace where a thread of the projects it
   * owns works: its tools start there and write only there (a checkout the
   * extension made for it). Read as the thread's agent starts; ignored for a
   * thread with its own worktree or box, and for a folder outside the
   * workspace. `undefined` keeps the workspace.
   */
  threadFolder?(record: ProjectRecord, thread: ThreadRecord): string | undefined
  /**
   * How many threads of a project it owns may work at once, when it keeps
   * its own count (slots of its own): read when the project mounts. The
   * largest of the host's and the extensions' answers holds; `undefined`
   * keeps the host's.
   */
  maxChildren?(record: ProjectRecord): number | undefined
  apply(ctx: Context, project: ProjectExtensionTarget): void | Promise<void>
}

/** What a {@link ProjectExtension} adds to a project's system prompts. */
export interface ProjectInstructions {
  coordinator?: string
  thread?: string
}

/** The host's thread limit, raised to the largest an extension asks for this project; `undefined` when neither says. */
export function extensionMaxChildren(host: number | undefined, extensions: readonly ProjectExtension[], record: ProjectRecord): number | undefined {
  const asked = extensions.flatMap(extension => {
    const value = extension.maxChildren?.(record)
    return value !== undefined && Number.isSafeInteger(value) && value >= 1 ? [value] : []
  })
  if (asked.length === 0) return host
  return Math.max(host ?? DEFAULT_THREAD_LIMITS.maxChildren, ...asked)
}

/** A host prompt with the extensions' words for one role after it, each as its own paragraph. */
export function withExtensionInstructions(base: string, extensions: readonly ProjectExtension[], record: ProjectRecord, role: keyof ProjectInstructions): string {
  const added = extensions.map(extension => extension.instructions?.(record)?.[role]?.trim()).filter((text): text is string => Boolean(text))
  return [base, ...added].join('\n\n')
}

export interface ProjectExtensionTarget {
  record: ProjectRecord
  /** The workspace the project host serves. */
  workspace: string
}

/** A Project thread's box, as the composition layer opens it. */
export interface ThreadBox {
  machine: MachineSpec
  /** The workspace inside the box. */
  cwd: string
  /** Let go of the box for this agent (it pauses once idle). */
  close(): void
  /** Run a command in the box (git and gh for the thread's branch and pull request); answers its output. */
  run: ProjectGitCommand
}

export interface ThreadMachines {
  /** The thread's box, started or resumed; `undefined` runs it on this host. */
  open(thread: ThreadRecord): Promise<ThreadBox | undefined>
  /** Stop and forget the boxes of these threads (their project was deleted). */
  forget(threadIds: readonly string[]): Promise<void>
}

/** The note in a folder's state directory that names the folder, for {@link knownProjectWorkspaces}. */
const WORKSPACE_NOTE = 'workspace.json'

/**
 * Folders whose projects a Project host has opened under this tnega home, so
 * a server that starts can find them (folders opened before the note existed
 * are found once opened again, or from the folders the caller lists).
 */
export async function knownProjectWorkspaces(): Promise<string[]> {
  const root = dirname(workspaceStateDir(resolveTnegaHome()))
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    try {
      const note: unknown = JSON.parse(await readFile(join(root, entry, WORKSPACE_NOTE), 'utf8'))
      const path: unknown = typeof note === 'object' && note !== null ? Reflect.get(note, 'path') : undefined
      // A note copied from another folder's directory does not count.
      if (typeof path === 'string' && workspaceStorageKey(path) === entry) found.push(path)
    } catch {
      // No note: a folder from before notes, or not a project folder.
    }
  }
  return found
}

/** Whether a folder has any project state under this tnega home. */
export function hasProjectState(workspace: string): boolean {
  return existsSync(join(workspaceStateDir(workspace), 'blackboard')) || existsSync(join(resolve(workspace), '.tnega', 'blackboard'))
}

/** The store workspace a project's Thread Sessions live under: beside the project's artifacts in the folder. */
export function projectThreadWorkspace(workspace: string, projectId: string): string {
  return join(resolve(workspace), '.tnega', 'projects', projectId)
}

/** 一个打开着的 Project：它的作用域与其中的服务。 */
export interface OpenProject {
  record: ProjectRecord
  ctx: Context
  box: BoxService
  threads: ThreadService
  blackboard: BlackboardService
  artifacts: ArtifactStore
  registry: AgentRegistry
  tools: ToolsService
  routines: RoutineRunner
  directory: string
}

/** What one thread (or the whole project) has consumed. */
export interface UsageTotals {
  responses: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  /** Time spent inside turns, summed from turn start to turn end. */
  activeMs: number
  turns: number
}

export interface ProjectUsage {
  total: UsageTotals
  /** Totals for events at or after `since`, when it was asked for. */
  since?: UsageTotals
  byThread: Array<UsageTotals & { threadId: string; lastActiveAt?: number }>
}

function emptyTotals(): UsageTotals {
  return { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, activeMs: 0, turns: 0 }
}

function addTotals(into: UsageTotals, from: UsageTotals): void {
  into.responses += from.responses
  into.promptTokens += from.promptTokens
  into.completionTokens += from.completionTokens
  into.cachedTokens += from.cachedTokens
  into.activeMs += from.activeMs
  into.turns += from.turns
}

/** Tokens from the usage each response reported; active time from turn boundaries. */
export function sessionTotals(events: readonly SessionEvent[]): UsageTotals {
  const metrics = foldUsage(events)
  let activeMs = 0
  let turns = 0
  let started: number | undefined
  for (const event of events) {
    if (event.type === 'turn/start') started = event.ts
    else if (event.type === 'turn/end' && started !== undefined) {
      activeMs += Math.max(0, event.ts - started)
      turns += 1
      started = undefined
    }
  }
  return {
    responses: metrics.responses,
    promptTokens: metrics.promptTokens,
    completionTokens: metrics.completionTokens,
    cachedTokens: metrics.cachedTokens,
    activeMs,
    turns,
  }
}

/**
 * Where a project stands, for the project list: how many decisions wait on
 * the user, how many threads failed, and how many work now. A thread waiting
 * on the coordinator is not the user's turn; only an open decision card is.
 * The coordinator is not counted.
 */
export interface ProjectThreadSummary {
  /** Open decision cards: what waits on the user. */
  waiting: number
  failed: number
  working: number
}

/**
 * One thread in the project list, so the sidebar can show a project's threads
 * under its chat without opening the project. The coordinator is left out.
 */
export interface ProjectThreadEntry {
  id: string
  label: string
  state: string
  /** Running now (a mounted project's registry); a project that is not mounted runs nothing. */
  working: boolean
  updatedAt: number
  /** What it is doing, or why it failed: one line, only while it works or after it failed. */
  detail?: string
  /** The question of its open decision card: it waits on the person. */
  asking?: string
}

/** A project in the list: where its threads stand, the threads themselves, and the pull requests they opened. */
export type ProjectListEntry = ProjectRecord & { threads: ProjectThreadSummary; threadList: ProjectThreadEntry[]; pullRequests: ProjectPullRequest[] }

interface IdleStatus {
  threads: ProjectThreadSummary
  threadList: ProjectThreadEntry[]
  resources: FactRecord[]
}

/** The threads under a project's chat: top-level only, newest change first, without the coordinator. */
export function listThreads(
  threads: ReadonlyArray<{ id: string; label?: unknown; state: string; depth?: unknown; updatedAt?: unknown; detail?: unknown }>,
  coordinatorId: string,
  running: (id: string) => boolean = () => false,
  asking: ReadonlyMap<string, string> = new Map(),
): ProjectThreadEntry[] {
  return threads
    .filter(thread => thread.id !== coordinatorId && (typeof thread.depth !== 'number' || thread.depth <= 1))
    .map(thread => {
      const working = running(thread.id)
      const detail = working || thread.state === 'failed' ? oneLine(thread.detail) : undefined
      const question = oneLine(asking.get(thread.id))
      return {
        id: thread.id,
        label: typeof thread.label === 'string' && thread.label ? thread.label : 'Thread',
        state: thread.state,
        working,
        updatedAt: typeof thread.updatedAt === 'number' ? thread.updatedAt : 0,
        ...(detail ? { detail } : {}),
        ...(question ? { asking: question } : {}),
      }
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** A list line: the first line of a text, at most 120 characters. */
function oneLine(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const line = text.trim().split('\n')[0]?.trim() ?? ''
  return line.length > 120 ? `${line.slice(0, 119)}…` : line || undefined
}

/** Each thread's open decision card, by the thread that asked it: its question. */
function openDecisionsByThread(facts: readonly FactRecord[]): Map<string, string> {
  const asking = new Map<string, string>()
  for (const fact of facts) {
    if (fact.deleted || typeof fact.data !== 'object' || fact.data === null || Reflect.get(fact.data, 'state') !== 'open') continue
    const threadId: unknown = Reflect.get(fact.data, 'threadId') ?? Reflect.get(fact.data, 'askedBy')
    const question: unknown = Reflect.get(fact.data, 'question')
    if (typeof threadId === 'string' && typeof question === 'string' && !asking.has(threadId)) asking.set(threadId, question)
  }
  return asking
}

/** Count thread states; `running` overrides a stale stored state the way the UI does. */
export function summarizeThreads(
  threads: ReadonlyArray<{ id: string; state: string }>,
  coordinatorId: string,
  running: (id: string) => boolean = () => false,
  openDecisions = 0,
): ProjectThreadSummary {
  const summary: ProjectThreadSummary = { waiting: openDecisions, failed: 0, working: 0 }
  for (const thread of threads) {
    if (thread.id === coordinatorId) continue
    if (thread.state === 'failed') summary.failed += 1
    else if (running(thread.id)) summary.working += 1
  }
  return summary
}

/** Open decision cards among a project's `decision` facts. */
function openDecisionCount(facts: readonly FactRecord[]): number {
  return facts.filter(fact => !fact.deleted && typeof fact.data === 'object' && fact.data !== null
    && Reflect.get(fact.data, 'state') === 'open').length
}

export interface ProjectSnapshot {
  project: ProjectRecord
  running: Record<string, boolean>
  coordinatorId: string
  /** 消息流游标：下次带 `after` 拉取就能只补新消息。 */
  cursor: number
  threads: ThreadRecord[]
  /** 主对话时间线：用户发言、协调者发言与 Thread 卡片。 */
  messages: BoxEnvelope[]
  /** 发给 coordinator 的子 Agent inbox 信封；前端将其归入对应的 Subagent 卡片。 */
  inboxMessages: BoxEnvelope[]
  /** User-facing Thread chat, including tool-published messages. */
  threadMessages: BoxEnvelope[]
  /** Agent-to-Agent exchanges, independent of their timeline placement. */
  agentMessages: BoxEnvelope[]
  memory: FactRecord[]
  library: { artifacts: FactRecord[]; resources: FactRecord[] }
  routines: FactRecord[]
  /** Emoji reactions on messages, oldest first. */
  reactions: BoxReaction[]
  /** Decisions waiting on the user (open cards), oldest first. */
  decisions: UserDecision[]
}

export interface ProjectThreadDetail {
  thread: ThreadRecord
  events: SessionEvent[]
}

/** workspace 级的 Project 目录作用域：只装 Blackboard 与 Project 身份。 */
interface IndexScope {
  ctx: Context
  projects: ProjectsService
}

/**
 * Project Host：把 Project 作用域装配起来，并把它的读写整理成 Web 需要的形状。
 *
 * 它只做组合：
 *
 * - **挑 Provider**。Blackboard、Artifact Store、Box、Thread 各挂一个本地实现；模型、工具
 *   与资源由宿主按 Project 授权组合。这里没有协作业务状态 —— 事实都在 Blackboard 与各
 *   Agent 的 Session 里。
 * - **索引与作用域分开**。Project 目录（`project` 记录）挂在 workspace 级的 Blackboard 上，
 *   每个 Project 的共享事实挂在它自己的 Blackboard 上；两处都不复制对方的内容。
 * - **一个 Project 一个作用域**。同一 Project 只挂一次；重启进程后重新装配，未确认的消息
 *   由 Project Loop 重投。
 * - **授权按 Thread 收窄**。工具守卫读取该 Thread 记录的权限，没有记录的调用按最窄处理。
 */
export class ProjectHost {
  private readonly workspace: string
  private readonly tnegaRoot: string
  private readonly options: ProjectHostOptions
  private readonly open = new Map<string, Promise<OpenProject>>()
  private readonly permissions = new Map<string, PermissionMode>()
  private readonly roles = new Map<string, ProjectAgentRole>()
  /** Summaries of projects that are not mounted: nothing changes them until they are. */
  private readonly idleSummaries = new Map<string, IdleStatus>()
  private readonly pullRequests: PullRequestStates
  /** Projects being deleted: nothing mounts them again meanwhile. */
  private readonly deleting = new Map<string, Promise<void>>()
  /** Projects being unmounted for idleness: a mount waits for it, then mounts afresh. */
  private readonly unmounting = new Map<string, Promise<void>>()
  /** When each mounted project was last asked for. */
  private readonly lastUsed = new Map<string, number>()
  /** How many open watches each project has. */
  private readonly watchers = new Map<string, number>()
  private idleSweep: NodeJS.Timeout | undefined
  private indexScope: Promise<IndexScope> | undefined
  private readonly coordinatorExtra: ReadonlySet<string>

  constructor(options: ProjectHostOptions) {
    if (!options?.workspace || typeof options.workspace !== 'string') {
      throw new Error('project host requires a workspace')
    }
    this.options = options
    this.coordinatorExtra = new Set((options.extensions ?? []).flatMap(extension => extension.coordinatorTools ?? []))
    this.pullRequests = new PullRequestStates(options.pullRequestLookup)
    this.workspace = resolve(options.workspace)
    this.tnegaRoot = workspaceProjectStateRoot(this.workspace)
    const idle = options.idleUnmountMs
    if (idle !== undefined && idle > 0) {
      this.idleSweep = setInterval(() => { void this.unmountIdle(idle) }, Math.max(1_000, Math.min(60_000, Math.floor(idle / 2))))
      this.idleSweep.unref()
    }
  }

  /** How many projects are mounted (or still unmounting) on this host. */
  mountedCount(): number {
    return this.open.size + this.unmounting.size
  }

  /** Whether anyone has this project open in a window now. */
  watched(projectId: string): boolean {
    return (this.watchers.get(projectId) ?? 0) > 0
  }

  /**
   * Unmount every project idle for at least `idleMs`: nobody watching, no
   * Agent running, no approval waiting, nothing queued for a thread (unless
   * the project is paused, which keeps its queue for later). Answers the ids
   * it unmounted. `evenWatched` unmounts a project someone watches too (the
   * node is draining: the window reconnects to the next node).
   */
  async unmountIdle(idleMs: number, now = Date.now(), options: { evenWatched?: boolean } = {}): Promise<string[]> {
    const unmounted: string[] = []
    const watched = (id: string): boolean => options.evenWatched !== true && this.watched(id)
    for (const [id, mounting] of [...this.open]) {
      if (this.unmounting.has(id) || this.deleting.has(id)) continue
      if (now - (this.lastUsed.get(id) ?? now) < idleMs || watched(id)) continue
      const project = await mounting.catch(() => undefined)
      if (!project || this.open.get(id) !== mounting) continue
      if (!await this.idle(project)) continue
      if (this.open.get(id) !== mounting || watched(id)) continue
      const unmounting = (async () => {
        this.open.delete(id)
        this.lastUsed.delete(id)
        await project.ctx.fiber.dispose()
      })()
      this.unmounting.set(id, unmounting)
      try {
        await unmounting
        unmounted.push(id)
      } catch {
        // A failed dispose leaves nothing mounted either; the next request mounts afresh.
      } finally {
        if (this.unmounting.get(id) === unmounting) this.unmounting.delete(id)
      }
    }
    return unmounted
  }

  private async idle(project: OpenProject): Promise<boolean> {
    if (project.registry.list().some(agent => agent.status === 'running')) return false
    if (this.options.approvals.pendingFor(project.record.id)) return false
    if (project.record.paused === true) return true
    for (const thread of await project.threads.list()) {
      if ((await project.box.inbox(agentAddress(thread.id))).length) return false
    }
    return true
  }

  /** 建 Project：只建身份与目录，不拉起 Agent。 */
  async create(input: { name: string; goal?: string; kind?: ProjectKind }): Promise<ProjectRecord> {
    const projects = await this.projects()
    return await projects.create(input)
  }

  async list(): Promise<ProjectRecord[]> {
    return await (await this.projects()).list()
  }

  /**
   * The project list with each project's thread summary and pull requests, so
   * the sidebar can light up projects that need the user and show where their
   * pull requests stand.
   */
  async listWithStatus(): Promise<ProjectListEntry[]> {
    const records = await this.list()
    return await Promise.all(records.map(async record => {
      const status = await this.status(record).catch((): IdleStatus => ({ threads: { waiting: 0, failed: 0, working: 0 }, threadList: [], resources: [] }))
      return { ...record, threads: status.threads, threadList: status.threadList, pullRequests: this.pullRequests.summarize(status.resources) }
    }))
  }

  /**
   * A mounted project answers from its live registry. One that is not mounted
   * has nothing running, so its stored thread records are read once from its
   * Blackboard (without mounting it, which would start its Agents) and cached
   * until it is mounted.
   */
  private async status(record: ProjectRecord): Promise<IdleStatus> {
    const mounted = this.open.get(record.id)
    if (mounted) {
      const project = await mounted
      const records = await project.threads.list()
      const running = (id: string) => project.registry.get(id)?.status === 'running'
      const decisions = await project.blackboard.list('decision')
      return {
        threads: summarizeThreads(records, record.coordinatorId, running, openDecisionCount(decisions)),
        threadList: listThreads(records, record.coordinatorId, running, openDecisionsByThread(decisions)),
        resources: await project.blackboard.list('resource'),
      }
    }
    const cached = this.idleSummaries.get(record.id)
    if (cached) return cached
    const ctx = new Context()
    try {
      await ctx.plugin(blackboardLocal, { root: join(this.tnegaRoot, 'projects', record.id, 'blackboard') })
      const board = ctx.get('blackboard')
      const threads = (await board.list('agent')).flatMap(fact => {
        const data = typeof fact.data === 'object' && fact.data !== null ? fact.data : undefined
        const state: unknown = data ? Reflect.get(data, 'state') : undefined
        return typeof state === 'string' && data
          ? [{ id: fact.id, state, label: Reflect.get(data, 'label'), depth: Reflect.get(data, 'depth'), updatedAt: Reflect.get(data, 'updatedAt'), detail: Reflect.get(data, 'detail') }]
          : []
      })
      // Stored "working" is stale here: nothing runs in a project that is not mounted.
      const decisions = await board.list('decision')
      const summary = {
        threads: summarizeThreads(threads, record.coordinatorId, undefined, openDecisionCount(decisions)),
        threadList: listThreads(threads, record.coordinatorId, undefined, openDecisionsByThread(decisions)),
        resources: await board.list('resource'),
      }
      if (!this.open.has(record.id)) this.idleSummaries.set(record.id, summary)
      return summary
    } finally {
      await ctx.fiber.dispose()
    }
  }

  async get(id: string): Promise<ProjectRecord | undefined> {
    return await (await this.projects()).get(id)
  }

  async update(id: string, patch: { archived?: boolean }, author = 'user'): Promise<ProjectRecord> {
    return await (await this.projects()).update(id, patch, author)
  }

  /**
   * Delete a project: stop its scope and wait for the work it still has in
   * flight (replies being published, memory being extracted, schedule
   * updates), then remove its records and folders. A request that arrives
   * meanwhile finds no project instead of mounting it again.
   */
  async delete(id: string, author = 'user'): Promise<void> {
    const running = this.deleting.get(id)
    if (running) return await running
    const deleting = this.remove(id, author)
    this.deleting.set(id, deleting)
    try {
      await deleting
    } finally {
      if (this.deleting.get(id) === deleting) this.deleting.delete(id)
    }
  }

  private async remove(id: string, author: string): Promise<void> {
    // Synchronously: from here on, a request finds the project being deleted.
    const mounted = this.open.get(id)
    this.open.delete(id)
    this.lastUsed.delete(id)
    await this.unmounting.get(id)?.catch(() => undefined)
    if (mounted) await mounted.then(project => project.ctx.fiber.dispose()).catch(() => undefined)
    this.idleSummaries.delete(id)
    const threadIds = await this.threadIds(id).catch(() => [])
    const machines = this.options.threadMachines
    if (machines) await machines.forget(threadIds)
    // Thread checkouts and clones (on this host, or a box's own clone inside this folder) and their
    // branches, unless a branch holds commits found nowhere else.
    await discardThreadWorktrees({
      root: this.workspace,
      threadIds,
      checkoutRoots: [join(this.tnegaRoot, 'worktrees'), join(this.workspace, '.tnega', 'worktrees')],
      branch: threadId => threadBranch(id, threadId),
      clones: threadClonesRoot(this.workspace),
    }).catch(() => undefined)
    const effects = this.options.effects
    if (effects) {
      for (const entry of await effects.schedules(ROUTINE_SCHEDULE)) {
        if (entry.spec.projectId === id) await effects.unschedule(ROUTINE_SCHEDULE, entry.key)
      }
    }
    const store = this.options.threadSessions
    if (store) {
      const key = projectThreadWorkspace(this.workspace, id)
      for (const session of await store.list(key).catch(() => [])) await store.delete(key, session.id)
    }
    await (await this.projects()).delete(id, author)
    await rm(projectSessionRoot(this.workspace, id), { recursive: true, force: true })
    await rm(join(this.workspace, '.tnega', 'projects', id), { recursive: true, force: true })
  }

  /** 打开（或复用已打开的）Project 作用域，并保证协调者 Thread 存在。 */
  async mount(projectId: string): Promise<OpenProject> {
    this.lastUsed.set(projectId, Date.now())
    const existing = this.open.get(projectId)
    if (existing) return await existing
    const unmounting = this.unmounting.get(projectId)
    if (unmounting) {
      await unmounting.catch(() => undefined)
      return await this.mount(projectId)
    }
    const deleting = this.deleting.get(projectId)
    if (deleting) {
      await deleting.catch(() => undefined)
      throw new Error(`project not found: ${projectId}`)
    }
    const mounting = (async () => {
      const record = await this.get(projectId)
      if (!record) throw new Error(`project not found: ${projectId}`)
      this.idleSummaries.delete(projectId)
      const ctx = new Context()
      try {
        return await this.assemble(record, ctx)
      } catch (error) {
        await ctx.fiber.dispose()
        throw error
      }
    })()
    this.open.set(projectId, mounting)
    try {
      return await mounting
    } catch (error) {
      if (this.open.get(projectId) === mounting) this.open.delete(projectId)
      throw error
    }
  }

  async snapshot(projectId: string): Promise<ProjectSnapshot> {
    const project = await this.mount(projectId)
    const facts = await project.blackboard.list('message')
    const envelopes = facts.map(fact => fact.data as BoxEnvelope)
    const messages = envelopes.filter(envelope => envelope.placement.kind === 'main')
    const inboxMessages = envelopes.filter(envelope => envelope.sender.kind === 'agent'
      && envelope.sender.id !== project.record.coordinatorId
      && envelope.recipients.some(recipient => recipient.kind === 'agent'
        && recipient.id === project.record.coordinatorId))
    const threads = await project.threads.list()
    return {
      project: project.record,
      running: Object.fromEntries(threads.map(thread => [thread.id, project.registry.get(thread.id)?.status === 'running'])),
      coordinatorId: project.record.coordinatorId,
      cursor: facts.reduce((max, fact) => Math.max(max, fact.seq), 0),
      threads,
      messages,
      inboxMessages,
      agentMessages: envelopes.filter(envelope => envelope.sender.kind === 'agent'
        && envelope.recipients.some(recipient => recipient.kind === 'agent')),
      threadMessages: envelopes.filter(envelope => envelope.placement.kind === 'thread'
        && (envelope.kind === 'user-thread' || envelope.kind === 'agent-reply')),
      memory: await project.blackboard.list('memory'),
      library: {
        artifacts: await project.blackboard.list('artifact'),
        resources: this.pullRequests.decorate(await project.blackboard.list('resource')),
      },
      routines: (await project.blackboard.list('routine')).filter(fact => !fact.deleted),
      reactions: await project.box.reactions(),
      decisions: await project.ctx.get('attention', false)?.list({ open: true }) ?? [],
    }
  }

  /** 主对话发言：送协调者 inbox，UI 立刻显示已接收，不等模型回复。 */
  async sendUserMessage(projectId: string, text: string, replyTo?: string, interrupt = false): Promise<BoxEnvelope> {
    const project = await this.mount(projectId)
    // 回复只认主对话里真实存在的消息；找不到就当作普通发言，而不是挂一个悬空引用。
    const source = replyTo
      ? (await project.box.timeline()).find(envelope => envelope.messageId === replyTo)
      : undefined
    return await project.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(project.record.coordinatorId)],
      placement: { kind: 'main' },
      kind: 'user-message',
      ...(interrupt ? { interrupt: true } : {}),
      text,
      ...(source ? { causationId: source.messageId } : {}),
    })
  }

  /** 用户给一条消息加上或撤回一个表情回应；只是显示，不唤醒任何 Agent。 */
  async react(projectId: string, messageId: string, emoji: string, on: boolean): Promise<BoxReaction | undefined> {
    const project = await this.mount(projectId)
    return await project.box.react({ messageId, emoji, by: USER_ADDRESS, on })
  }

  /**
   * 直接给某个 Thread 留言。协调者另收一条可追溯的活动通知，而不是把用户的话当成自己的
   * 指令塞进协调者的 inbox；通知只进它的上下文、不唤醒它，也不出现在主对话里。
   */
  async sendThreadMessage(projectId: string, threadId: string, text: string, interrupt = false): Promise<BoxEnvelope> {
    const project = await this.mount(projectId)
    const thread = await project.threads.get(threadId)
    if (!thread) throw new Error(`thread not found: ${threadId}`)
    const envelope = await project.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(threadId)],
      placement: { kind: 'thread', threadId },
      kind: 'user-thread',
      ...(interrupt ? { interrupt: true } : {}),
      text,
    })
    if (threadId !== project.record.coordinatorId) {
      await project.box.send({
        sender: USER_ADDRESS,
        recipients: [agentAddress(project.record.coordinatorId)],
        placement: { kind: 'thread', threadId },
        kind: 'notice',
        text: `The user wrote in thread "${thread.label}" (${threadId}): ${text}`,
        threadId,
        causationId: envelope.messageId,
      })
    }
    return envelope
  }

  /** 订阅一个 Project 的变化：先补 `after` 之后的信封，再持续推送事实与授权请求。 */
  async watch(
    projectId: string,
    options: { after?: number; send: (event: Record<string, unknown>) => void },
  ): Promise<() => void> {
    const project = await this.mount(projectId)
    this.watchers.set(projectId, (this.watchers.get(projectId) ?? 0) + 1)
    let unwatched = false
    const unwatch = (): void => {
      if (unwatched) return
      unwatched = true
      const left = (this.watchers.get(projectId) ?? 1) - 1
      if (left > 0) this.watchers.set(projectId, left)
      else this.watchers.delete(projectId)
      this.lastUsed.set(projectId, Date.now())
    }
    const disposers: Array<() => void> = [unwatch]
    const buffered: Array<Record<string, unknown>> = []
    let ready = false
    const send = (event: Record<string, unknown>): void => {
      if (ready) options.send(event)
      else buffered.push(event)
    }
    // 活的输出：Agent 正在生成的正文按块推下去，状态变化也推 —— 否则界面只能在整轮结束、
    // 回复发布之后才知道发生了什么，看起来就是「没有响应」。
    const attached = new Set<string>()
    const attach = (agentId: string, agent: LiveAgent): void => {
      if (attached.has(agentId)) return
      attached.add(agentId)
      disposers.push(agent.ctx.on('session/event', (event: SessionEvent) => {
        if (event.type === 'tool/call') {
          send({ type: 'activity', agentId, text: describeToolCall(String(event.payload.name), event.payload.arguments) })
          return
        }
        if (event.type !== 'assistant/chunk') return
        const payload = event.payload
        if (typeof payload.content !== 'string' || !payload.content) return
        send({ type: 'chunk', agentId, text: payload.content })
      }))
    }
    disposers.push(project.ctx.on('agent/created', (event: { id: string; agent: LiveAgent }) => {
      attach(event.id, event.agent)
    }))
    disposers.push(project.ctx.on('agent/status', (event: { id: string; status: string }) => {
      send({ type: 'agent-status', agentId: event.id, status: event.status })
    }))
    disposers.push(project.ctx.on('blackboard/commit', (event: { records: readonly FactRecord[] }) => {
      for (const record of event.records) {
        // 消息用和补齐时一样的帧推下去：订阅方只认一种消息形状，不会「补齐有、实时没有」。
        if (record.kind === 'message') {
          send({ type: 'message', seq: record.seq, envelope: record.data })
          continue
        }
        send({
          type: 'commit',
          kind: record.kind,
          id: record.id,
          seq: record.seq,
          deleted: record.deleted,
          data: record.data,
          // 谁写的、第几版：产物卡片按作者挂到 Thread 上，编辑记忆要带版本号。
          author: record.author,
          version: record.version,
          updatedAt: record.updatedAt,
          source: record.source,
        })
      }
    }))
    disposers.push(this.options.approvals.attach(projectId, event => send(event)))
    disposers.push(project.ctx.on('project/updated', (record: ProjectRecord) => send({ type: 'project', project: record })))
    try {
      // Subscribe before any asynchronous reads; buffer changes across the snapshot.
      const active = project.registry.list()
      for (const agent of active) attach(agent.id, agent)
      if (options.after !== undefined) {
        for (const fact of await project.blackboard.list('message', { after: options.after })) {
          send({ type: 'message', seq: fact.seq, envelope: fact.data })
        }
      }
      options.send({ type: 'snapshot', snapshot: await this.snapshot(projectId) })
      for (const event of buffered) options.send(event)
      buffered.length = 0
      ready = true
      for (const agent of active) {
        if (agent.status !== 'running') continue
        const last = (await agent.session.read()).findLast(event => event.type === 'tool/call')
        if (agent.status === 'running' && last?.type === 'tool/call') send({ type: 'activity', agentId: agent.id, text: describeToolCall(String(last.payload.name), last.payload.arguments) })
      }
    } catch (error) {
      for (const dispose of disposers.reverse()) dispose()
      throw error
    }
    const heartbeat = setInterval(() => send({ type: 'heartbeat', at: Date.now() }), 15_000)
    heartbeat.unref?.()
    return () => {
      clearInterval(heartbeat)
      for (const dispose of disposers.reverse()) dispose()
    }
  }

  /** Thread 详情：该 Agent 的 Session 事件与它当前的记录。 */
  async thread(projectId: string, threadId: string): Promise<ProjectThreadDetail> {
    const project = await this.mount(projectId)
    const thread = await project.threads.get(threadId)
    if (!thread) throw new Error(`thread not found: ${threadId}`)
    return { thread, events: await this.readSession(project, threadId) }
  }

  /**
   * 读一份已进入 Library 的产物。只认 Blackboard 里登记过的哈希：Library 里看不到的
   * 内容，HTTP 面也拿不到。
   */
  async artifact(projectId: string, hash: string): Promise<{ mediaType: string; content: Uint8Array } | undefined> {
    const project = await this.mount(projectId)
    const field = (data: unknown, key: string): unknown => data && typeof data === 'object' ? Reflect.get(data, key) : undefined
    for (const fact of await project.blackboard.list('artifact')) {
      const versions = field(fact.data, 'hash') === hash ? [fact] : await project.blackboard.history('artifact', fact.id)
      const version = versions.find(entry => !entry.deleted && field(entry.data, 'hash') === hash)
      if (!version) continue
      const value = field(version.data, 'mediaType')
      const mediaType = typeof value === 'string' ? value : 'text/plain'
      return { mediaType, content: await project.artifacts.get(hash) }
    }
    return undefined
  }

  /** 停下一个 Thread 正在跑的工作；它之后仍能接收新的要求。 */
  async stopThread(projectId: string, threadId: string): Promise<boolean> {
    const project = await this.mount(projectId)
    const agent = project.registry.get(threadId)
    if (!agent || agent.status !== 'running') return false
    agent.cancel({ type: 'user' })
    return true
  }

  /** 暂停派工和定时任务，取消正在跑的 Agent，直到用户明确恢复。 */
  async stop(projectId: string): Promise<number> {
    const project = await this.mount(projectId)
    const previous = project.record.paused === true
    project.record.paused = true
    try {
      Object.assign(project.record, await (await this.projects()).update(projectId, { paused: true }, 'user'))
    } catch (error) {
      project.record.paused = previous
      throw error
    }
    project.ctx.emit('project/updated', project.record)
    let stopped = 0
    for (const agent of project.registry.list()) {
      if (agent.status !== 'running') continue
      agent.cancel({ type: 'user' })
      stopped += 1
    }
    return stopped
  }

  async resume(projectId: string): Promise<void> {
    const project = await this.mount(projectId)
    const record = await (await this.projects()).update(projectId, { paused: false }, 'user')
    Object.assign(project.record, record, { paused: false })
    project.ctx.emit('project/updated', project.record)
    project.ctx.emit('project/resumed', { projectId })
    await project.routines.tick()
  }

  /** 人收下（或重新打开）一个 Thread。重新打开回到空闲，等下一条消息。 */
  async setThreadResolved(projectId: string, threadId: string, resolved: boolean): Promise<ThreadRecord> {
    const project = await this.mount(projectId)
    const thread = await project.threads.get(threadId)
    if (!thread || thread.id === project.record.coordinatorId) throw new Error(`thread not found: ${threadId}`)
    if (resolved && thread.state === 'working') {
      project.registry.get(threadId)?.cancel({ type: 'user' })
    }
    return await project.threads.setState(threadId, resolved ? 'resolved' : 'idle')
  }

  /** 每个 Thread 与整个 Project 的消耗；`since` 给出时另算这之后的部分（比如「今天」）。 */
  async usage(projectId: string, since?: number): Promise<ProjectUsage> {
    const project = await this.mount(projectId)
    const total = emptyTotals()
    const recent = emptyTotals()
    const byThread: ProjectUsage['byThread'] = []
    for (const thread of await project.threads.list()) {
      const events = await this.readSession(project, thread.id)
      const totals = sessionTotals(events)
      addTotals(total, totals)
      if (since !== undefined) addTotals(recent, sessionTotals(events.filter(event => event.ts >= since)))
      const last = events.at(-1)
      byThread.push({ threadId: thread.id, ...totals, ...(last ? { lastActiveAt: last.ts } : {}) })
    }
    return { total, byThread, ...(since !== undefined ? { since: recent } : {}) }
  }

  async createRoutine(projectId: string, input: { title: unknown; prompt: unknown; schedule: unknown; enabled?: unknown }): Promise<FactRecord> {
    return await (await this.mount(projectId)).routines.create(input, 'user')
  }

  async updateRoutine(projectId: string, routineId: string, patch: Record<string, unknown>): Promise<FactRecord> {
    return await (await this.mount(projectId)).routines.update(routineId, patch, 'user')
  }

  async runRoutine(projectId: string, routineId: string): Promise<FactRecord> {
    return await (await this.mount(projectId)).routines.run(routineId, 'user')
  }

  /** 记忆版本：谁在什么时候写了什么，用来追溯来源。 */
  async memoryHistory(projectId: string, memoryId: string): Promise<FactRecord[]> {
    const project = await this.mount(projectId)
    return await project.blackboard.history('memory', memoryId)
  }

  /**
   * 写入、修改或删除一条项目记忆。
   *
   * 用户编辑走的是和 Agent 完全相同的条件提交：改一条已存在的记忆必须带上读到的版本号，
   * 版本不符就带着当前记录失败，由调用界面重新读取后再提交 —— 不会覆盖掉刚写进去的内容。
   */
  async writeMemory(
    projectId: string,
    input: { id?: string; text: string; tags?: string[]; expectedVersion?: number | null; deleted?: boolean },
  ): Promise<FactRecord> {
    const project = await this.mount(projectId)
    const id = input.id ?? randomUUID()
    const data: Record<string, unknown> = { text: input.text }
    if (input.tags?.length) data.tags = input.tags
    const expected = input.id === undefined ? null : input.expectedVersion
    return await project.blackboard.commit({
      kind: 'memory',
      id,
      data,
      author: 'user',
      ...(expected !== undefined ? { expectedVersion: expected } : {}),
      ...(input.deleted === true ? { deleted: true } : {}),
    })
  }

  /** 授权决定：把某个待批准的越权调用放行或拒绝。 */
  decide(projectId: string, approvalId: string, allow: boolean, once = false): boolean {
    return this.options.approvals.decide(approvalId, projectId, allow, once)
  }

  /** The user picked an option on a decision card; the asking Agent hears it as their message. */
  async answerDecision(projectId: string, decisionId: string, choice: number): Promise<UserDecision> {
    const project = await this.mount(projectId)
    const attention = project.ctx.get('attention', false)
    if (!attention) throw new AttentionError(`decision not found: ${decisionId}`, 'ATTENTION_NOT_FOUND')
    return await attention.answer(decisionId, choice)
  }

  async dispose(): Promise<void> {
    if (this.idleSweep) clearInterval(this.idleSweep)
    this.idleSweep = undefined
    await Promise.allSettled([...this.unmounting.values()])
    const pending = [...this.open.values()]
    this.open.clear()
    for (const project of pending) {
      await project.then(entry => entry.ctx.fiber.dispose()).catch(() => undefined)
    }
    const index = this.indexScope
    this.indexScope = undefined
    if (index) await index.then(entry => entry.ctx.fiber.dispose()).catch(() => undefined)
  }

  /**
   * Bring the server's control loop in step with this folder's projects, for
   * a server that just started: every enabled routine gets its schedule entry
   * (routines made before the server had a schedule, or changed while it was
   * down), and a project with a thread that was working when the server
   * stopped gets a `run.wake` so it mounts and its threads recover. Reads the
   * stored facts; mounts nothing. `bootId` keys the wakes of one start.
   */
  async reconcile(bootId: string): Promise<{ routines: number; woken: string[] }> {
    const effects = this.options.effects
    if (!effects) return { routines: 0, woken: [] }
    let routines = 0
    const woken: string[] = []
    for (const record of await this.list()) {
      if (this.deleting.has(record.id)) continue
      const facts = await this.readBoard(record.id, async board => ({
        routines: (await board.list<RoutineData>('routine')).filter(fact => !fact.deleted),
        working: (await board.list('agent')).some(fact => !fact.deleted && typeof fact.data === 'object' && fact.data !== null
          && Reflect.get(fact.data, 'state') === 'working'),
      }))
      for (const fact of facts.routines) {
        await this.mirrorRoutine(effects, record.id, fact.id, fact.data)
        if (fact.data.enabled) routines += 1
      }
      if (facts.working && record.paused !== true && !record.archived && !this.open.has(record.id)) {
        await effects.enqueue({
          kind: RUN_WAKE,
          key: `project:${record.id}:${bootId}`,
          payload: { source: 'project', workspace: this.workspace, projectId: record.id },
        })
        woken.push(record.id)
      }
    }
    return { routines, woken }
  }

  /** Read a project's Blackboard: the live one when mounted, else a short-lived one of its own. */
  private async readBoard<T>(projectId: string, read: (board: BlackboardService) => Promise<T>): Promise<T> {
    const mounted = this.open.get(projectId)
    if (mounted) return await read((await mounted).blackboard)
    const ctx = new Context()
    try {
      await ctx.plugin(blackboardLocal, { root: join(this.tnegaRoot, 'projects', projectId, 'blackboard') })
      return await read(ctx.get('blackboard'))
    } finally {
      await ctx.fiber.dispose()
    }
  }

  private async projects(): Promise<ProjectsService> {
    this.indexScope ??= (async () => {
      // A server finds folders with projects from these notes when it starts (see knownProjectWorkspaces).
      await mkdir(this.tnegaRoot, { recursive: true })
      await writeFile(join(this.tnegaRoot, WORKSPACE_NOTE), `${JSON.stringify({ path: this.workspace })}\n`, 'utf8')
      const ctx = new Context()
      await ctx.plugin(blackboardLocal, { root: join(this.tnegaRoot, 'blackboard') })
      await ctx.plugin(projectLocal, { root: join(this.tnegaRoot, 'projects') })
      return { ctx, projects: ctx.get('projects') }
    })()
    return (await this.indexScope).projects
  }

  /** The first folder an extension gives this thread, when it is inside the workspace. */
  private extensionFolder(record: ProjectRecord, thread: ThreadRecord): string | undefined {
    for (const extension of this.options.extensions ?? []) {
      const folder = extension.threadFolder?.(record, thread)
      if (folder === undefined) continue
      // A folder that is not there yet (its checkout failed) leaves the thread in the workspace.
      if (!existsSync(resolve(this.workspace, folder))) return undefined
      // Compared with links followed, as the sandbox fixes its write root: a link inside the
      // workspace that points outside it would otherwise widen the fence.
      const root = realpathSync.native(this.workspace)
      const absolute = realpathSync.native(resolve(this.workspace, folder))
      const inside = relative(root, absolute)
      if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined
      return absolute
    }
    return undefined
  }

  private async assemble(record: ProjectRecord, ctx: Context): Promise<OpenProject> {
    const directory = join(this.tnegaRoot, 'projects', record.id)
    const config = this.options.builtinTools
    await ctx.plugin(runtimeCapabilities, {
      workspace: this.workspace,
      permission: this.options.permission,
      ...(this.options.sandboxRequired ? { sandboxRequired: true } : {}),
      ...(this.options.sandboxNetwork !== undefined ? { sandboxNetwork: this.options.sandboxNetwork } : {}),
      sessionId: record.id,
      builtin: config === false ? false : { ...(config ?? {}) },
      ptc: false,
      toolCatalog: true,
      requestRetry: true,
    })
    // Routines and reports reason about dates; threads inherit it below.
    await ctx.plugin(projectClock)
    await ctx.plugin(blackboardLocal, { root: join(directory, 'blackboard') })
    await ctx.plugin(artifactLocal, { root: join(this.workspace, '.tnega', 'projects', record.id, 'artifacts') })
    await ctx.plugin(boxBlackboard, { projectId: record.id })
    await ctx.plugin(agents)
    await ctx.plugin(runSummary)
    if (this.options.builtinTools !== false) await installBuiltinSkills()
    const maxDepth = this.options.maxDepth ?? DEFAULT_THREAD_LIMITS.maxDepth
    const hiders = (this.options.extensions ?? []).flatMap(extension => extension.hiddenTools ? [extension.hiddenTools.bind(extension)] : [])
    const roleOf = (thread: ThreadRecord) => projectAgentRole(thread, maxDepth, this.coordinatorExtra,
      hiders.length ? new Set(hiders.flatMap(hide => hide(record, thread) ?? [])) : undefined)
    const forge = this.options.pullRequestForge
    const hostWorktrees = new ProjectWorktrees(this.workspace, directory, record.id, undefined, join(this.tnegaRoot, 'worktrees'), forge ? { forge } : {})
    // A thread in a box has its box from before its Agent exists: its branch is made in the box.
    const boxes = new Map<string, Promise<ThreadBox | undefined>>()
    const boxFor = (thread: ThreadRecord): Promise<ThreadBox | undefined> => {
      const machines = this.options.threadMachines
      if (!machines || !thread.parentId || this.options.builtinTools === false) return Promise.resolve(undefined)
      let box = boxes.get(thread.id)
      if (!box) {
        box = machines.open(thread)
        boxes.set(thread.id, box)
        box.catch(() => { if (boxes.get(thread.id) === box) boxes.delete(thread.id) })
      }
      return box
    }
    ctx.fiber.effect(() => () => {
      for (const box of boxes.values()) void box.then(open => open?.close(), () => undefined)
      boxes.clear()
    }, 'thread boxes')
    /**
     * Where a thread's branch lives: a worktree under the box's own workspace
     * (`.tnega/worktrees/<id>` in the member's folder, made by git in the box),
     * or one under the tnega home on this host.
     */
    const worktreesFor = async (thread: ThreadRecord): Promise<ProjectWorktrees> => {
      const box = await boxFor(thread)
      if (!box) return hostWorktrees
      return new ProjectWorktrees(box.cwd, directory, record.id, box.run, posix.join(box.cwd, '.tnega', 'worktrees'), { remote: true, ...(forge ? { forge } : {}) })
    }
    await ctx.plugin(threadLocal, {
      // Each Agent sees only its role's tools: smaller requests, and the
      // coordinator routes work instead of doing it.
      prepareWorkspace: async (thread: ThreadRecord) => thread.parentId && this.options.builtinTools !== false
        ? (await worktreesFor(thread)).prepare(thread.id, thread.workspace) : undefined,
      completionCheck: async (thread: ThreadRecord) => {
        if (!thread.workspace) return undefined
        try { return await (await worktreesFor(thread)).completion(thread.workspace) }
        catch (error) { return `Cannot verify code delivery: ${error instanceof Error ? error.message : String(error)}` }
      },
      setupAgent: async (agentCtx: Context, thread: ThreadRecord) => {
        scopeAgentTools(agentCtx, roleOf(thread))
        const unattended = this.options.unattended
        if (unattended) {
          limitUnattendedTurns(agentCtx, unattended, {
            agent: () => registry.get(thread.id),
            isRoutine: async () => (await ctx.get('blackboard').list<RoutineData>('routine'))
              .some(fact => !fact.deleted && fact.data.threadId === thread.id),
            watched: () => this.watched(record.id),
            onLimit: hit => {
              const why = hit.kind === 'time'
                ? `Stopped: the turn ran past the ${Math.round(hit.turnMs / 60_000)}-minute limit for unattended work`
                : `Stopped: the turn used ${hit.used} tokens, over this routine's budget of ${hit.budget}`
              // Once the turn has closed, the thread reports itself blocked: its parent hears
              // why, and the report sets the state, so the end of the turn cannot undo it.
              // The coordinator has no parent: it tells the person in the main conversation.
              const stopped = registry.get(thread.id)
              const parentId = thread.parentId
              if (stopped) {
                void stopped.whenIdle().then(() => ctx.get('box').send({
                  sender: agentAddress(thread.id),
                  recipients: [parentId ? agentAddress(parentId) : USER_ADDRESS],
                  placement: parentId ? { kind: 'thread', threadId: thread.id } : { kind: 'main' },
                  // The main conversation shows the coordinator's replies, not reports.
                  kind: parentId ? 'blocked' : 'agent-reply',
                  text: why,
                }).then(async () => {
                  // A report sets a thread's state where its parent reads it; nobody reads the coordinator's.
                  if (!parentId) await threads.setState(thread.id, 'blocked', why)
                })).catch(() => undefined)
              }
            },
          })
        }
        if (!thread.parentId) return
        this.permissions.set(thread.id, thread.permission)
        this.roles.set(thread.id, roleOf(thread))
        const box = await boxFor(thread)
        if (box) {
          agentCtx.fiber.effect(() => () => {
            boxes.delete(thread.id)
            box.close()
          }, 'thread box')
        }
        const folder = thread.workspace || box ? undefined : this.extensionFolder(record, thread)
        const cwd = thread.workspace?.cwd ?? box?.cwd ?? folder ?? this.workspace
        const local = agentCtx.isolate('fs').isolate('process').isolate('search').isolate('spillStore').isolate('sandbox').isolate('skills').isolate('memory')
        const config = this.options.builtinTools
        await local.plugin(runtimeCapabilities, {
          workspace: cwd,
          ...(box ? { machine: box.machine } : {}),
          permission: thread.permission,
          ...(this.options.sandboxRequired ? { sandboxRequired: true } : {}),
          ...(this.options.sandboxNetwork !== undefined ? { sandboxNetwork: this.options.sandboxNetwork } : {}),
          sessionId: thread.id,
          promptWorkspace: box ? box.cwd : this.workspace,
          // A folder an extension hands the thread is code it works on: spill and skills stay the project's.
          ...(folder ? { stateWorkspace: this.workspace } : {}),
          builtin: config === false ? false : { ...(config ?? {}) },
          // The PTC runtime is project-scoped; a thread mounts only its tool.
          ptc: false,
          // Workspace memory belongs to the Project's workspace, not the thread's
          // worktree; the "project" scope is the Project's shared records.
          memory: {
            workspace: this.workspace,
            shared: blackboardMemoryFolder(agentCtx.get('blackboard')),
            ...(this.options.userMemory ? { user: this.options.userMemory } : {}),
          },
        })
        await local.plugin(toolBlackboard, { cwd })
        await local.plugin(toolJobs, { resolveSession: (id?: string) => registry.get(id ?? thread.id)?.session })
        await local.plugin(toolPtc, {
          mode: this.options.systemConfig?.codeMode ? 'ptc' : 'native',
          resolveSession: (id?: string) => registry.get(id ?? thread.id)?.session,
        })
        const localTools: ToolsService = local.get('tools')
        for (const definition of toolService.list()) {
          if (!localTools.has(definition.schema.name)) localTools.register(definition)
        }
        localTools.guard(projectToolGuard(id => this.roles.get(id)))
        localTools.guard(permissionGuard(this.options.permission, record.id, this.options.approvals, {
          workspace: cwd,
          review: request => reviewAutomaticApproval(ctx, request),
          agentMode: id => this.permissions.get(id) ?? 'read-only',
          delegated: isThread,
          delegateApproval: (request, review) => threadApprovals.request(request, review),
        }))
        if (thread.workspace) {
          localTools.register({
            schema: { name: 'deliver_thread', description: 'Deliver this Thread’s committed and verified code as its single pull request. Pushes without force, opens or reuses the PR, and verifies the remote head. Report failures as blockers; retry only after resolving them.',
              parameters: { type: 'object', properties: { title: { type: 'string', minLength: 1 }, body: { type: 'string', minLength: 1 } }, required: ['title', 'body'], additionalProperties: false } },
            execute: async (input: unknown, options) => {
              if (!input || typeof input !== 'object') throw new Error('Delivery requires a title and body')
              const title: unknown = Reflect.get(input, 'title')
              const body: unknown = Reflect.get(input, 'body')
              if (typeof title !== 'string' || typeof body !== 'string') throw new Error('Delivery requires a title and body')
              if (options.agentId !== thread.id) throw new Error('Only the owning Thread can deliver its code')
              const current = await threads.get(thread.id)
              if (!current?.workspace) throw new Error('Thread workspace is unavailable')
              try {
                const workspace = await (await worktreesFor(current)).deliver(current.workspace, { title, body }, options.signal)
                await threads.setWorkspace(thread.id, workspace)
                await threads.setState(thread.id, 'working')
                const pr = workspace.pullRequest
                if (!pr) throw new Error('Pull request verification failed')
                const outcome = { kind: 'pull-request' as const, status: 'opened' as const, title: `Pull request #${pr.number}`, url: pr.url, number: pr.number, branch: workspace.branch }
                const board: BlackboardService = ctx.get('blackboard')
                const id = gitResourceId(outcome)
                const previous = await board.read('resource', id)
                await board.commit({ kind: 'resource', id, data: gitResourceData(outcome), author: thread.id, source: { agentId: thread.id }, expectedVersion: previous?.version ?? null })
                return workspace
              } catch (error) {
                await threads.setState(thread.id, 'blocked', `Code delivery blocked: ${error instanceof Error ? error.message : String(error)}`)
                throw error
              }
            },
          })
        }
      },
      // The skill index joins these personas when the agent assembles its
      // prompt frame (the skills plugin adds it), so it is not repeated here.
      coordinatorPrompt: withExtensionInstructions(COORDINATOR_SYSTEM_PROMPT, this.options.extensions ?? [], record, 'coordinator'),
      threadPrompt: withExtensionInstructions(THREAD_SYSTEM_PROMPT, this.options.extensions ?? [], record, 'thread'),
      projectId: record.id,
      root: directory,
      sessionRoot: projectSessionRoot(this.workspace, record.id),
      ...(this.options.threadSessions ? { sessionLog: this.threadLog(record.id, this.options.threadSessions) } : {}),
      llm: this.options.llm,
      ...(this.options.contextWindow !== undefined
        ? { contextWindow: this.options.contextWindow }
        : {}),
      permission: this.options.permission,
      ...(this.options.maxDepth !== undefined ? { maxDepth: this.options.maxDepth } : {}),
      ...(() => {
        const maxChildren = extensionMaxChildren(this.options.maxChildren, this.options.extensions ?? [], record)
        return maxChildren !== undefined ? { maxChildren } : {}
      })(),
    })

    await ctx.plugin(toolBlackboard, { cwd: this.workspace })
    await ctx.plugin(toolThread)
    await ctx.plugin(toolBox)
    await ctx.plugin(attentionBlackboard)
    await ctx.plugin(toolAttention)

    const registry = ctx.get('agents')
    // Pushes and pull requests a thread makes become Library cards with their status.
    trackGitOutcomes(ctx, ctx.get('blackboard'), registry.list().map(agent => ({ id: agent.id, ctx: agent.ctx })))
    await ctx.plugin(jobsLocal)
    await ctx.plugin(toolJobs, { resolveSession: (agentId?: string) => registry.get(agentId ?? record.coordinatorId)?.session })
    await ctx.plugin(continuationNudge)
    await ctx.plugin(loopGuard)
    const threads = ctx.get('threads')
    const toolService = ctx.get('tools')
    // Review first with trusted room evidence; an undecided call waits on its
    // direct parent, which can decide or forward the exact call to the user.
    const isThread = (agentId: string | undefined): boolean => agentId !== undefined && agentId !== record.coordinatorId
    const systemConfig = this.options.systemConfig ?? {}
    await mountApprovalReview(ctx, {
      config: systemConfig, workspace: this.workspace, adapter: this.options.llm,
      session: agentId => agentId ? registry.get(agentId)?.session : registry.get(record.coordinatorId)?.session,
      mode: async agentId => {
        if (isThread(agentId)) return 'auto'
        const session = registry.get(record.coordinatorId)?.session
        return (session ? foldApprovalMode(await session.read()) : undefined) ?? systemConfig.approvalReview?.defaultMode ?? 'manual'
      },
      evidenceMessages: async (messages, agentId) => {
        const envelopes = await ctx.box.timeline()
        const humanIds = new Set(envelopes.filter(envelope => envelope.sender.kind === 'user').map(envelope => `box:${envelope.messageId}`))
        const own = messages.map(message => {
          if (message.role !== 'user' || !message.name || !humanIds.has(message.name)) return message
          return { role: message.role, content: message.content }
        })
        if (!isThread(agentId)) return own
        const room = envelopes
          .filter(envelope => envelope.sender.kind === 'user' && envelope.placement.kind === 'main' && envelope.kind === 'user-message')
          .slice(-ROOM_EVIDENCE_MESSAGES)
          .map(envelope => ({ role: 'user' as const, content: envelope.text }))
        return [...room, ...own]
      },
    })
    const permission: PermissionMode = this.options.permission
    const track = (entry: ThreadRecord): void => {
      this.permissions.set(entry.id, entry.permission)
      this.roles.set(entry.id, roleOf(entry))
    }
    await threads.ensureRoot(record)
    const threadApprovals = mountThreadApprovals(ctx, { projectId: record.id, approvals: this.options.approvals })
    for (const thread of await threads.list()) track(thread)
    ctx.on('thread/spawned', (event: { thread: ThreadRecord }) => track(event.thread))
    toolService.guard(projectToolGuard(agentId => this.roles.get(agentId)))
    toolService.guard(permissionGuard(permission, record.id, this.options.approvals, {
      workspace: this.workspace,
      review: request => reviewAutomaticApproval(ctx, request),
      // 没有记录的 Agent（例如 Thread 内部再起的普通 Subagent）按最窄处理。
      agentMode: agentId => this.permissions.get(agentId) ?? 'read-only',
      delegated: isThread,
      delegateApproval: (request, review) => threadApprovals.request(request, review),
    }))

    mountProjectMemory(ctx, { directory, blackboard: ctx.blackboard, config: systemConfig })
    for (const extension of this.options.extensions ?? []) {
      await ctx.plugin({ name: extension.name, apply: (scope: Context) => extension.apply(scope, { record, workspace: this.workspace }) })
    }
    const extensionSettles = (this.options.extensions ?? []).flatMap(extension => extension.settles ? [extension.settles] : [])
    const quiet = (this.options.extensions ?? []).flatMap(extension => extension.quietReports ? [extension.quietReports.bind(extension)] : [])
    await ctx.plugin(projectLoop, {
      projectId: record.id,
      ...(quiet.length ? { quietReports: (thread: ThreadRecord): QuietReports => {
        const answers = quiet.map(rule => rule(record, thread))
        return answers.includes('unread') ? 'unread' : answers.includes(true)
      } } : {}),
      isPaused: () => record.paused === true,
      ...(extensionSettles.length ? { settles: ((call, input) => extensionSettles.some(rule => rule(call, input))) satisfies SettleRule } : {}),
    })
    const routines = new RoutineRunner({
      blackboard: ctx.get('blackboard'),
      threads,
      box: ctx.get('box'),
      coordinatorId: record.coordinatorId,
      isPaused: () => record.paused === true,
    })
    registerRoutineTools(toolService, routines)
    const effects = this.options.effects
    if (effects) {
      // The server's scheduler runs them: mirror every routine now and on each change.
      const mirror = async (routineId: string): Promise<void> => {
        const fact = await ctx.get('blackboard').read<RoutineData>('routine', routineId)
        await this.mirrorRoutine(effects, record.id, routineId, fact && !fact.deleted ? fact.data : undefined)
      }
      // A delete waits for updates under way, so none can schedule a routine of a deleted project.
      const mirroring = new Set<Promise<void>>()
      ctx.on('blackboard/commit', (event: { records: readonly FactRecord[] }) => {
        for (const entry of event.records) {
          if (entry.kind !== 'routine') continue
          const update = mirror(entry.id).catch(() => undefined)
          mirroring.add(update)
          void update.finally(() => mirroring.delete(update))
        }
      })
      ctx.fiber.effect(() => async () => { await Promise.all([...mirroring]) }, 'routine schedule updates')
      for (const fact of await routines.list()) await this.mirrorRoutine(effects, record.id, fact.id, fact.data)
    } else {
      routines.start()
    }
    ctx.fiber.effect(() => () => routines.dispose(), 'stop routines')
    await ctx.plugin(ptcCapability, {
      mode: this.options.systemConfig?.codeMode ? 'ptc' : 'native',
      ...(this.options.ptcRuntime ? { runtime: this.options.ptcRuntime } : {}),
      resolveSession: (agentId?: string) => registry.get(agentId ?? record.coordinatorId)?.session,
    })

    return {
      record,
      ctx,
      box: ctx.get('box'),
      threads,
      blackboard: ctx.get('blackboard'),
      artifacts: ctx.get('artifacts'),
      registry,
      tools: toolService,
      routines,
      directory,
    }
  }

  /** Every thread of a project, from its Blackboard, without mounting it. */
  private async threadIds(projectId: string): Promise<string[]> {
    return await this.readBoard(projectId, async board => (await board.list('agent')).map(fact => fact.id))
  }

  /** Keep the server's schedule entry for one routine in step with its fact; `undefined` removes it. */
  private async mirrorRoutine(effects: EffectService, projectId: string, routineId: string, data: RoutineData | undefined): Promise<void> {
    const key = routineScheduleKey(projectId, routineId)
    if (!data?.enabled) {
      await effects.unschedule(ROUTINE_SCHEDULE, key)
      return
    }
    await effects.schedule({
      kind: ROUTINE_SCHEDULE,
      key,
      spec: { workspace: this.workspace, projectId, routineId, schedule: data.schedule },
      nextRunAt: data.nextRunAt,
    })
  }

  private threadLog(projectId: string, store: SessionStore): (threadId: string) => SessionBackend {
    const key = projectThreadWorkspace(this.workspace, projectId)
    return threadId => store.backend(key, threadId)
  }

  /**
   * 读某个 Thread 的 Session；不激活 Agent，只看已经落盘的事实。
   *
   * 先确认文件存在再打开：`SessionLog` 第一次读不存在的文件时会把它建出来，于是「在 UI
   * 里看过一眼」会在磁盘上留下一个没有 Agent 身份的假 Session。
   */
  private async readSession(project: OpenProject, threadId: string): Promise<SessionEvent[]> {
    const live = project.registry.get(threadId)
    if (live) return await live.session.read()
    const target = project.threads.sessionLog(threadId)
    if (typeof target === 'string' && !existsSync(target)) return []
    let log: SessionLog | undefined
    try {
      log = typeof target === 'string' ? new SessionLog(target) : SessionLog.readOnly(target)
      await log.init()
      return await log.read()
    } catch {
      // 还没跑过的 Thread 没有历史，不是错误。
      return []
    } finally {
      await log?.close().catch(() => undefined)
    }
  }
}
