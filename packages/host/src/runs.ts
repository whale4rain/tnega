import type { MemoryFolder } from '@tnega/memory'
import { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError, errorMessage, readJsonBody, sendError, sendJson, writeSse } from '@tnega/web-kit'
import { MAX_RUN_BODY_BYTES, adapterFromConfig, browserWorkerProfiles, compactionAdapter, computerSpec, hostPlugins, isActive, mountBrowser, parseRunAttachments, permissionNotice, processesFor, resolveSessionLlm, runKey, searchApiKey, sessionModelRoute, userMessage, withSessionLog } from './support.js'
import type { BoxRun, ResidentAgentEntry, ServerContext } from './context.js'
import { agents, continuationNudge, findInterruptedTurn, recoverInterruptedTurn, type AgentCreationOptions, type AgentHandle, type AgentRegistry, type AgentStreamEvent, type LiveAgent } from '@tnega/agent'
import { Context, type Fiber, type Plugin } from '@tnega/core'
import { observePtc } from './ptc-observation.js'
import { observeCompaction } from '@tnega/compaction'
import { autoNameSession } from '@tnega/compaction'
import { autoContextBudget } from '@tnega/compaction'
import type { PtcRuntimeQuickjsConfig } from '@tnega/ptc-runtime-quickjs'
import { userQuestions, formatQuestionAnswer, type PendingQuestionRequest, type QuestionAnswers } from '@tnega/user-questions'
import { toolQuestion } from '@tnega/tool-question'
import { mountApprovalReview, reviewAutomaticApproval } from '@tnega/approval-host'
import { createCodingAgentPlugin, createSlashRegistry, generatePlan, type CodingService, type Plan, type SlashCommandResult } from '@tnega/coding-agent'
import { openaiCompatAdapter } from '@tnega/llm'
import { routedAdapter, runSettings } from '@tnega/run-settings'
import { changeGoal, createGoal, goalTools, readGoal, writeGoal } from '@tnega/goal'
import { personaFor } from '@tnega/persona'
import { repairUnclosed, session, SessionLockedError, SessionLog, type AgentType, type ModelAttachment, type ModelMessage, type PlanPayload, type SessionEvent } from '@tnega/session'
import { PlaywrightBrowserHost } from '@tnega/browser-playwright'
import { subagentLocal } from '@tnega/subagent-local'
import { toolSubagent } from '@tnega/tool-subagent'
import { ProcessRegistry, tools, type ToolsService } from '@tnega/tools'
import type { SecretVault } from '@tnega/secrets-local'
import { ApprovalBroker, permissionGuard, type PermissionMode } from '@tnega/approval-host'
import { boxMcp, runtimeCapabilities, sandboxedPermission, type SandboxNetworkSettings, type SandboxNetworkSource } from '@tnega/runtime'
import { workspaceSubagentRoot } from '@tnega/home'
import { captureFileEditBaseline, captureWritePreimage, editedFiles } from '@tnega/workspace-files'
import { toolWebSearch } from '@tnega/tool-web-search'
import { builtinTools, createAgentRuntime, type AgentRuntime } from '@tnega/runtime'
import { readSystemConfig, updateSystemConfig, type EffectiveLlmConfig, type SystemConfig } from '@tnega/config'
import type { SandboxNetworkRequest } from '@tnega/sandbox'
import { SessionLeaseError, SessionNotFoundError, type SessionStore } from '@tnega/session-store'
import type { RunFrame } from './run-feed.js'

export async function handleRun(
  req: IncomingMessage,
  res: ServerResponse,
  context: ServerContext,
  workspace: string,
  id: string,
): Promise<void> {
  if (isActive(context.activeRuns, workspace, id)) {
    sendError(res, 409, 'session already has an active run')
    return
  }
  const body = await readJsonBody(req, MAX_RUN_BODY_BYTES)
  const resumeQueued = body.resumeQueued === true
  const attachments = parseRunAttachments(body.attachments)
  if (typeof attachments === 'string') {
    sendError(res, 400, attachments)
    return
  }
  if (!resumeQueued && !attachments.length && (typeof body.prompt !== 'string' || !body.prompt.trim())) {
    sendError(res, 400, 'prompt is required')
    return
  }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  const requestId = submissionId(body.requestId)
  // Who asked: on a server with boxes, their run works in their own box.
  const accountId = context.web.attributes(req).principal?.accountId
  const summary = await context.sessions.summary(workspace, id)
  const sandboxRequired = context.sandboxRequired?.(workspace) === true
  const permission: PermissionMode = sandboxRequired ? sandboxedPermission(summary.permission ?? 'read-only') : summary.permission ?? 'read-only'
  const agentType = summary.agentType ?? 'general'
  const coding = agentType === 'coding'
  // The persona opens the prompt frame the agent assembles (skills, memory
  // and workspace instructions are added after it), rebuilt at compaction.
  const persona = personaFor(agentType)
  const mode = summary.mode ?? 'auto'

  const config = await readSystemConfig(context.configFile)
  const { effective, apiKey } = resolveSessionLlm(config, summary.model, summary.reasoningEffort)
  if (!effective.apiKeySet) {
    sendError(res, 400, 'API key is not configured')
    return
  }
  if (!apiKey) {
    sendError(res, 400, 'API key is not configured')
    return
  }

  if (resumeQueued || context.resident && (mode === 'auto' || mode === 'goal')) {
    await runResidentTurn(context, res, workspace, id, {
      prompt,
      permission,
      ...(sandboxRequired ? { sandboxRequired: true } : {}),
      sessionId: id,
      approvals: context.approvals,
      agentType,
      goalMode: mode === 'goal',
      effective,
      apiKey,
      route: sessionModelRoute(context.sessions, context.configFile, workspace, id),
      sessions: context.sessions,
      config,
      sandboxNetwork: sandboxNetworkFrom(context.configFile),
      resumeQueued,
      attachments,
      ...(accountId ? { accountId } : {}),
      ...(requestId ? { requestId } : {}),
      ...(context.ptcRuntime ? { ptcRuntime: context.ptcRuntime } : {}),
      ...(context.browser ? { browser: context.browser } : {}),
      processes: processesFor(context, workspace),
      ...(context.secrets ? { secrets: context.secrets } : {}),
      ...userMemoryOf(context, workspace),
      hostPlugins: hostPlugins(context, workspace),
    })
    return
  }

  await evictResident(context, workspace, id)

  const controller = new AbortController()
  const adapter = adapterFromConfig(effective, apiKey)
  const route = sessionModelRoute(context.sessions, context.configFile, workspace, id)
  let runtime: AgentRuntime | undefined
  let approvalFiber: { dispose(): Promise<void> } | undefined
  let box: BoxRun | undefined
  try {
    box = await boxFor(context, workspace, id, accountId, controller.signal)
    runtime = await createAgentRuntime({
      cwd: box?.cwd ?? workspace,
      persona,
      ...(box ? { machine: box.machine } : {}),
      sessionFile: context.sessions.backend(workspace, id),
      durableInbox: true,
      ...(context.ptcRuntime ? { ptcRuntime: context.ptcRuntime } : {}),
      ptc: { mode: config.codeMode ? 'ptc' : 'native' },
      // A model or effort chosen mid-run takes effect at the next step.
      llm: routedAdapter(route.adapterFor, adapter),
      ...(effective.contextWindow !== undefined ? { contextWindow: effective.contextWindow } : {}),
      allowNetwork: true,
      allowShell: true,
      sandboxMode: permission,
      ...(sandboxRequired ? { sandboxRequired: true } : {}),
      sandboxNetwork: sandboxNetworkFrom(context.configFile),
      office: agentType === 'work' ? true : 'auto',
      ...(context.secrets ? { secrets: { vault: context.secrets, sessionId: id } } : {}),
      ...userMemoryOf(context, workspace),
      ...computerSpec(config, route.vision),
      // The web and desktop clients render sent files and agent UI.
      reply: true,
      builtinTools: {
        cwd: box?.cwd ?? workspace,
        allowNetwork: true,
        allowShell: true,
        ...(config.fsGuard ? { fsGuard: config.fsGuard } : {}),
        allowOutsideWorkspace: permission === 'bypass',
        allowPrivateNetwork: permission === 'bypass',
        processes: processesFor(context, workspace),
      },
      plugins: [
        // In a box, MCP servers run in the box (none when its image cannot run them), and no
        // skill tools read this host's disk.
        ...(coding ? [createCodingAgentPlugin({ cwd: workspace, mode, registerAgent: false, ...(box ? { mcp: boxMcp(box.machine, box.cwd) ?? false, skills: false } : {}) })] : []),
        ...hostPlugins(context, workspace),
      ],
    })
    const toolService = runtime.root.get('tools')
    await runtime.root.plugin(toolWebSearch, { apiKey: searchApiKey(effective, apiKey) })
    await mountBrowser(runtime.root, context.browser)
    const settingsRoot = runtime.root
    await settingsRoot.plugin(runSettings, {
      // This runtime's own agent has no id; anything else is a subagent.
      session: (agentId: string | undefined) => agentId === undefined ? settingsRoot.get('session') : undefined,
      selection: route.selection,
      permissionNotice: (level: PermissionMode) => permissionNotice(level, workspace),
    })
    approvalFiber = await mountApprovalReview(runtime.root, {
      config, workspace, adapter, model: effective.model,
      session: () => runtime?.root.get('session'),
      mode: async () => (await context.sessions.summary(workspace, id)).approvalMode ?? config.approvalReview?.defaultMode ?? 'manual',
    })
    const root = runtime.root
    const questionInbox = runtime.inbox
    if (!questionInbox) throw new Error('Durable question inbox is unavailable')
    await root.plugin(userQuestions, {
      resolveSession: () => root.get('session'),
      deliverNonblocking: (request: PendingQuestionRequest, answers: QuestionAnswers) => deliverQuestionSteer(
        root.get('session'), input => questionInbox.steer(input), request, answers,
      ),
    })
    await root.plugin(toolQuestion, { agentId: id })
    context.questionRoots?.set(runKey(workspace, id), root)
    context.questionInboxes?.set(runKey(workspace, id), questionInbox)
    toolService.guard(permissionGuard(permission, runKey(workspace, id), context.approvals, {
      workspace,
      review: request => reviewAutomaticApproval(root, request),
      browserUrl: () => context.browser?.state().url,
    }))
  } catch (error) {
    await approvalFiber?.dispose()
    await runtime?.dispose()
    box?.release()
    sendError(res, error instanceof Error && 'code' in error && error.code === 'POOL_FULL' ? 503 : 500, `failed to start agent: ${errorMessage(error)}`)
    return
  }

  const key = runKey(workspace, id)
  context.activeRuns.set(key, controller)
  const stream = openRunStream(context, key, res)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders()
  const detachApproval = approvalsFor(context, key, res, stream)

  let ptcObservation: Fiber | undefined
  let compactionObservation: Fiber | undefined
  let editTracking: { session: SessionLog; startSeq: number; baseline: Awaited<ReturnType<typeof captureFileEditBaseline>> } | undefined

  try {
    ptcObservation = await observePtc(runtime.root, id, event => {
      stream.emit(event)
    })
    const sessionLog = runtime.root.get('session')
    compactionObservation = await observeCompaction(runtime.root, sessionLog, event => {
      stream.emit(event)
    })
    editTracking = {
      session: sessionLog,
      startSeq: (await sessionLog.read()).at(-1)?.seq ?? 0,
      baseline: await captureFileEditBaseline(workspace),
    }
    const editBaseline = editTracking.baseline
    const toolService = runtime.root.get('tools')
    toolService.guard(async request => {
      if (request.name === 'write_file' || request.name === 'edit_file') {
        await captureWritePreimage(workspace, editBaseline, request.input)
      }
      return undefined
    })
    const history = await sessionLog.deriveMessages()
    const emitSse = (event: Record<string, unknown>): void => {
      stream.emit(event)
    }
    let plan: Plan | undefined
    if (mode === 'plan') {
      plan = await ensurePlanForRun({
        adapter,
        session: sessionLog,
        messages: [...history, userMessage(prompt, attachments)],
        signal: controller.signal,
        emit: emitSse,
      })
      await sessionLog.append('user/message', {
        content: prompt,
        ...(attachments.length ? { attachments } : {}),
      })
      await sessionLog.append('assistant/message', {
        content: [plan.summary ?? 'Plan', ...plan.items.map((item, index) => `${index + 1}. ${item.title}`)].join('\n'),
      })
      await sessionLog.flush()
      await autoNameSession(sessionLog, adapter)
      await runtime.dispose()
      runtime = undefined
      stream.emit({ type: 'done' })
      return
    }
    // The agent builds the frame (persona, skills, memory, workspace
    // instructions) on a Session's first request; later runs reuse it from
    // the durable history until a compaction rebuilds it.
    const messages: ModelMessage[] = [
      ...history,
      userMessage(prompt, attachments),
    ]
    const agent = runtime.root.get('agent') as {
      runStream(
        input: { text: string; messages: typeof messages },
        options: { signal: AbortSignal },
      ): AsyncGenerator<AgentStreamEvent, unknown, void>
    }
    const iterator = agent.runStream(
      { text: prompt, messages },
      { signal: controller.signal },
    )
    while (true) {
      const next = await iterator.next()
      if (next.done) break
      try {
        stream.emit(next.value)
      } catch {
        // The client may have disconnected; the run itself must continue.
      }
    }
    // The model Run has closed; title generation is not a steering boundary.
    context.questionInboxes?.delete(key)
    await autoNameSession(sessionLog, adapter)
    stream.emit({ type: 'done' })
  } catch (error) {
    stream.emit({ type: 'error', message: errorMessage(error) })
  } finally {
    await ptcObservation?.dispose()
    await compactionObservation?.dispose()
    if (runtime && editTracking) {
      try {
        const edited = await editedFiles(workspace, editTracking.baseline,
          await editTracking.session.read(), editTracking.startSeq)
        if (edited.length) await editTracking.session.append('meta', { kind: 'files/edited', files: edited })
        await editTracking.session.flush()
      } catch {
        // A file summary must not prevent the run from closing.
      }
    }
    detachApproval()
    context.activeRuns.delete(key)
    stream.close()
    context.questionRoots?.delete(key)
    context.questionInboxes?.delete(key)
    await approvalFiber?.dispose()
    if (runtime) await runtime.dispose()
    box?.release()
    if (!res.destroyed && !res.writableEnded) res.end()
  }
}

/**
 * The stream a run writes its frames to: the client that started it, and
 * anyone who attaches while it runs (`RunFeeds`). Writes stop once the
 * client is gone; the run goes on.
 */
function openRunStream(context: ServerContext, key: string, res: ServerResponse): { emit(frame: RunFrame): void; close(): void } {
  const feed = context.runFeeds.open(key)
  return {
    emit: frame => {
      // Attached clients first: a broken socket of the starting client must neither starve them nor stop the run.
      feed.publish(frame)
      try {
        if (!res.destroyed && !res.writableEnded) writeSse(res, frame)
      } catch {
        // That client is gone; the run goes on.
      }
      // After the last frame, a client attaching gets `done` from the Session, not a feed that ends silently.
      const type = Reflect.get(frame, 'type')
      if (type === 'done' || type === 'error') feed.close()
    },
    close: () => feed.close(),
  }
}

/**
 * The Session is still written by another writer (the node that stopped,
 * until its lease or lock runs out), however deep the error that says so:
 * a store lease (`SessionLeaseError`) or a log lock (`SessionLockedError`).
 */
function heldElsewhere(error: unknown): boolean {
  for (let cause = error, depth = 0; cause instanceof Error && depth < 8; cause = cause.cause, depth++) {
    if (cause instanceof SessionLeaseError || cause instanceof SessionLockedError) return true
    if (cause.name === 'SessionLeaseError' || cause.name === 'SessionLockedError') return true
  }
  return false
}

/** How long a run's approvals wait for a client to attach again after its stream closed. */
const APPROVAL_REATTACH_MS = 30_000

/**
 * Show the run's approval requests on its stream. When the client that
 * started the run goes away, its pending approvals are cancelled, unless a
 * client attaches again within {@link APPROVAL_REATTACH_MS} (a cut stream
 * picked up through `attach`) and answers them there. The returned detach
 * runs once, at the latest when the run closes.
 */
function approvalsFor(context: ServerContext, key: string, res: ServerResponse, stream: { emit(frame: RunFrame): void }): () => void {
  let detached = false
  const detachBroker = context.approvals.attach(key, event => { stream.emit(event) })
  let timer: ReturnType<typeof setTimeout> | undefined
  const detach = (): void => {
    if (detached) return
    detached = true
    if (timer) clearTimeout(timer)
    detachBroker()
  }
  res.once('close', () => {
    // The run already closed: nothing waits for a client to come back.
    if (detached) return
    timer = setTimeout(() => { if (!context.runFeeds.watching(key)) detach() }, APPROVAL_REATTACH_MS)
    timer.unref()
  })
  return detach
}

function openSse(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders()
}

/**
 * `POST /api/sessions/:id/attach`: the rest of a session's run, for a client
 * whose run stream was cut (v2 gateway design §2.5). The gateway asks this
 * when the node streaming a run stops; a client asks it when its gateway
 * went away.
 *
 * - A run in flight here: its frames from now on, then `done`.
 * - A turn its node left unfinished, safe to repeat (`findInterruptedTurn`):
 *   resumed here, streamed like any run. A turn that may have done
 *   something already waits for the person, as after a restart.
 * - Nothing to continue: `done` at once; the client reads the Session.
 *
 * Frames sent before the cut are not sent again: the client's view of them
 * is replaced by the saved Session when the run ends.
 */
export async function handleAttach(
  req: IncomingMessage,
  res: ServerResponse,
  context: ServerContext,
  workspace: string,
  id: string,
): Promise<void> {
  const key = runKey(workspace, id)
  if (await followRun(context, key, res)) return
  // Deciding is one at a time per session; the picked-up run itself streams outside the queue.
  const picked = await context.runFeeds.serial(key, () => pickUpRun(req, res, context, workspace, id))
  await picked?.running
}

/** Stream the run in flight under `key` to `res` until its last frame; false when none runs here. */
async function followRun(context: ServerContext, key: string, res: ServerResponse): Promise<boolean> {
  let settle: (followed: boolean) => void = () => undefined
  const following = new Promise<boolean>(resolve => { settle = resolve })
  let last = false
  const stop = context.runFeeds.watch(key, frame => {
    const type = Reflect.get(frame, 'type')
    if (type === 'done' || type === 'error') last = true
    if (!res.destroyed && !res.writableEnded) writeSse(res, frame)
  }, () => settle(true))
  if (!stop) return false
  openSse(res)
  // What the run asked a person before the cut and still waits for.
  for (const frame of context.approvals.pendingRequests(key)) writeSse(res, frame)
  res.once('close', () => { stop(); settle(true) })
  await following
  stop()
  if (!res.destroyed && !res.writableEnded) {
    // A run that closed without its last frame (this node let the workspace go): the client reads the Session.
    if (!last) writeSse(res, { type: 'done' })
    res.end()
  }
  return true
}

/**
 * A turn its node left unfinished: pick it up here when that is safe, else
 * `done`. Answers the picked-up run once it is registered (its feed open),
 * so an attach queued behind this one follows it instead.
 */
async function pickUpRun(req: IncomingMessage, res: ServerResponse, context: ServerContext, workspace: string, id: string): Promise<{ running: Promise<void> } | undefined> {
  const key = runKey(workspace, id)
  // An attach that waited for another one may find that one's run going now.
  const following = followRun(context, key, res)
  if (context.runFeeds.watching(key)) return { running: following.then(() => undefined) }
  if (await following) return undefined
  if (isActive(context.activeRuns, workspace, id)) {
    sendError(res, 409, 'session already has an active run')
    return
  }
  const events: SessionEvent[] = []
  try {
    for await (const event of context.sessions.read(workspace, id)) events.push(event)
  } catch (error) {
    if (error instanceof SessionNotFoundError) throw new HttpError(404, `no session ${id} in this workspace`)
    throw error
  }
  // A log its node left mid-turn reads as the crash repair the next writer will close it with.
  const interrupted = findInterruptedTurn([...events, ...repairUnclosed(events)])
  if (!interrupted?.safe) {
    openSse(res)
    writeSse(res, { type: 'done' })
    res.end()
    return
  }
  const request = await residentQuestionRequest(context, workspace, id)
  try {
    const entry = context.residentAgents?.get(key) ?? await ensureResidentAgent(context, workspace, id, request)
    if (!await recoverInterruptedTurn(entry.agent)) {
      // Its turn still open in our view: the writer that stopped holds the log, so it was not repaired here yet.
      if (repairUnclosed(await entry.agent.session.read()).length) {
        await evictResident(context, workspace, id)
        throw new HttpError(409, 'session is still held by the node that stopped; try again shortly')
      }
      openSse(res)
      writeSse(res, { type: 'done' })
      res.end()
      return
    }
  } catch (error) {
    // The node that stopped held the Session until its writer lease runs out.
    if (heldElsewhere(error)) throw new HttpError(409, 'session is still held by the node that stopped; try again shortly')
    throw error
  }
  // A second attach that raced this one is already running it.
  if (isActive(context.activeRuns, workspace, id)) {
    sendError(res, 409, 'session already has an active run')
    return
  }
  const accountId = context.web.attributes(req).principal?.accountId
  // Registers the run (and its feed) before its first await.
  const running = runResidentTurn(context, res, workspace, id, {
    ...request,
    ...(accountId ? { accountId } : {}),
    ...(context.browser ? { browser: context.browser } : {}),
    hostPlugins: hostPlugins(context, workspace),
  })
  return { running }
}

/** The signed-in person's box for this run, when the server runs boxes; undefined on this host. */
async function boxFor(context: ServerContext, workspace: string, sessionId: string, accountId: string | undefined, signal?: AbortSignal): Promise<BoxRun | undefined> {
  if (!accountId || !context.machineFor) return undefined
  return await context.machineFor({ workspace, sessionId, accountId, ...(signal ? { signal } : {}) })
}

/**
 * Command network access as saved in Settings, read before every command so
 * a change applies to running sessions without restarting them.
 */
/**
 * Command network from the System Config, read before every command so a change in
 * Settings applies at once. An approved "always allow" adds its domains to the list.
 */
export function sandboxNetworkFrom(configFile: string | undefined): SandboxNetworkSettings {
  return {
    read: async (): Promise<SandboxNetworkRequest | undefined> => (await readSystemConfig(configFile)).sandbox?.network,
    remember: async (domains) => {
      const network = (await readSystemConfig(configFile)).sandbox?.network
      if (network?.mode !== 'allowlist') return
      const allowedDomains = [...new Set([...(network.allowedDomains ?? []), ...domains])]
      await updateSystemConfig({ sandbox: { network: { ...network, allowedDomains } } }, configFile)
    },
  }
}

export interface ResidentRunRequest {
  /** Command network access; defaults to the snapshot in `config`. */
  sandboxNetwork?: SandboxNetworkSource
  ptcRuntime?: PtcRuntimeQuickjsConfig
  resumeQueued?: boolean
  /** The client's id for this submission; a retry with the same id is admitted once. */
  requestId?: string
  attachments?: ModelAttachment[]
  browser?: PlaywrightBrowserHost
  processes?: ProcessRegistry
  /** The host's secret vault; the runtime binds it to this Session. */
  secrets?: SecretVault
  /** The person's user memory kept on the server (`ServerContext.userMemory`). */
  userMemory?: MemoryFolder
  /** Host-level plugins: the hot profile carrier and the plugin dev workshop. */
  hostPlugins?: readonly Plugin[]
  /** The signed-in person who asked; with boxes on, the turn works in their box. */
  accountId?: string
  /** The box this turn works in (set by `runResidentTurn`). */
  box?: BoxRun
  config: SystemConfig
  prompt: string
  permission: PermissionMode
  /** Commands always run in the sandbox (see `ServerContext.sandboxRequired`). */
  sandboxRequired?: boolean
  sessionId: string
  approvals: ApprovalBroker
  agentType: AgentType
  goalMode: boolean
  effective: EffectiveLlmConfig
  apiKey: string
  /** The Session's live model selection, read at every step. */
  route: ReturnType<typeof sessionModelRoute>
  /** Where the Session lives (`ctx.sessionStore` on the host root). */
  sessions: SessionStore
}

export async function evictResident(context: ServerContext, workspace: string, id: string): Promise<void> {
  const key = runKey(workspace, id)
  const entry = context.residentAgents?.get(key)
  if (!entry) return
  context.residentAgents?.delete(key)
  await entry.dispose()
}

export async function createResidentRuntime(
  workspace: string,
  req: ResidentRunRequest,
): Promise<{ root: Context; dispose: () => Promise<void> }> {
  const root = new Context()
  const currentPermission = async (): Promise<PermissionMode> => {
    const permission = (await req.sessions.summary(workspace, req.sessionId)).permission ?? 'read-only'
    return req.sandboxRequired ? sandboxedPermission(permission) : permission
  }
  const sessionOf = (agentId?: string) => root.get('agents', false)?.get(agentId ?? req.sessionId)?.session

  const box = req.box
  await root.plugin(runtimeCapabilities, {
    workspace: box?.cwd ?? workspace,
    ...(box ? { machine: box.machine } : {}),
    permission: currentPermission,
    ...(req.sandboxRequired ? { sandboxRequired: true } : {}),
    ...(req.sandboxNetwork ?? req.config.sandbox?.network ? { sandboxNetwork: req.sandboxNetwork ?? req.config.sandbox?.network } : {}),
    sessionId: req.sessionId,
    builtin: {
      allowNetwork: true,
      allowShell: true,
      ...(req.config.fsGuard ? { fsGuard: req.config.fsGuard } : {}),
      allowOutsideWorkspace: async () => (await currentPermission()) === 'bypass',
      allowPrivateNetwork: async () => (await currentPermission()) === 'bypass',
      ...(req.processes ? { processes: req.processes } : {}),
    },
    memory: req.userMemory ? { user: req.userMemory } : true,
    summary: true,
    // Documents are what a work session delivers, so its office tools are not
    // conditional on finding one first.
    office: req.agentType === 'work' ? true : 'auto',
    ...(req.secrets ? { secrets: { vault: req.secrets, sessionId: req.sessionId } } : {}),
    ...computerSpec(req.config, req.route.vision),
    // The web and desktop clients render sent files and agent UI.
    reply: true,
    // Long turns are fine while they keep moving; a turn that stalls is nudged, then parked.
    loopGuard: true,
    // Large tool families load on demand; a stream that breaks halfway is retried, not fatal.
    toolCatalog: true,
    requestRetry: true,
    jobs: { resolveSession: sessionOf },
    ptc: {
      mode: req.config.codeMode ? 'ptc' : 'native',
      ...(req.ptcRuntime ? { runtime: req.ptcRuntime } : {}),
      resolveSession: sessionOf,
    },
  })
  // The Session's persona opens the prompt frame every resident agent
  // assembles; skills, memory and workspace instructions follow it.
  const prompts = root.get('systemPrompt')
  root.effect(() => prompts.registerSection({ name: 'default:persona', order: 0, content: personaFor(req.agentType) }))
  if (req.agentType === 'coding') {
    await root.plugin(createCodingAgentPlugin({
      cwd: workspace,
      mode: 'auto',
      registerAgent: false,
      // In a box, MCP servers run in the box (none when its image cannot run them), and no
      // skill tools read this host's disk.
      ...(box ? { mcp: boxMcp(box.machine, box.cwd) ?? false, skills: false } : {}),
    }))
  }
  await root.plugin(agents)
  const registry = root.get('agents')
  // A turn that stops on "Let me run the tests:" is steered back to work.
  await root.plugin(continuationNudge)
  const toolService = root.get('tools')
  await root.plugin(userQuestions, {
    resolveSession: (agentId: string) => agentId === req.sessionId ? registry?.get(agentId)?.session : undefined,
    deliverNonblocking: async (request: PendingQuestionRequest, answers: QuestionAnswers) => {
      const agent = registry?.get(request.agentId)
      if (!agent) throw new Error('Question Agent is unavailable')
      await deliverQuestionSteer(agent.session, input => agent.steer(input), request, answers)
    },
  })
  await root.plugin(toolQuestion)
  await mountApprovalReview(root, {
    config: req.config, workspace,
    adapter: adapterFromConfig(req.effective, req.apiKey), model: req.effective.model,
    session: agentId => registry?.get(agentId ?? req.sessionId)?.session,
    mode: async () => (await req.sessions.summary(workspace, req.sessionId)).approvalMode ?? req.config.approvalReview?.defaultMode ?? 'manual',
  })
  await root.plugin(toolWebSearch, { apiKey: searchApiKey(req.effective, req.apiKey) })
  await mountBrowser(root, req.browser)
  // Model, effort and permission changed mid-turn apply at the next step.
  await root.plugin(runSettings, {
    session: (agentId: string | undefined) => agentId === req.sessionId ? registry?.get(agentId)?.session : undefined,
    selection: req.route.selection,
    permissionNotice: (level: PermissionMode) => permissionNotice(level, workspace),
  })
  toolService.guard(permissionGuard(currentPermission, runKey(workspace, req.sessionId), req.approvals, {
    workspace,
    review: request => reviewAutomaticApproval(root, request),
    browserUrl: () => req.browser?.state().url,
    agentMode: agentId => {
      const meta = registry?.get(agentId)?.meta
      if (!meta?.subagentMode) return undefined
      return meta.subagentPermission ?? (meta.subagentAllowShell ? 'workspace-write' : 'read-only')
    },
  }))
  await root.plugin(goalTools)
  // Subagents share this scope's tools, so in a box their commands and files are the box's too.
  // Their Sessions stay with the host's state, keyed by the host folder like the parent's.
  await root.plugin(subagentLocal, {
    cwd: workspace,
    storageRoot: workspaceSubagentRoot(workspace),
    llm: adapterFromConfig(req.effective, req.apiKey),
    ...(req.effective.contextWindow !== undefined ? { contextWindow: req.effective.contextWindow } : {}),
    allowShell: req.permission !== 'read-only',
    allowNetwork: true,
    permission: req.permission,
    profiles: browserWorkerProfiles(req.browser, req.effective, req.apiKey),
  })
  await root.plugin(toolSubagent)
  for (const plugin of req.hostPlugins ?? []) await root.plugin(plugin)
  return {
    root,
    dispose: async () => {
      await root.fiber.dispose()
    },
  }
}

export async function ensureResidentAgent(
  context: ServerContext,
  workspace: string,
  id: string,
  req: ResidentRunRequest,
): Promise<ResidentAgentEntry> {
  const key = runKey(workspace, id)
  const pending = context.residentCreation?.get(key)
  if (pending) return pending
  const creation = createResidentAgent(context, workspace, id, req)
  context.residentCreation?.set(key, creation)
  try { return await creation }
  finally { if (context.residentCreation?.get(key) === creation) context.residentCreation.delete(key) }
}

/**
 * Identity of a resident runtime: anything in here that changes has to rebuild
 * the runtime instead of reusing it.
 *
 * `permission` is part of it because `subagentLocal` snapshots the level (as
 * `permission` and `allowShell`) when the runtime is built: reusing a runtime
 * across a permission change would keep spawning subagents with the old level,
 * while the main session's own guard follows the live value.
 */
export function residentSignature(req: ResidentRunRequest): string {
  return [
    req.effective.baseUrl,
    req.effective.model,
    req.apiKey,
    req.effective.reasoningEffort ?? '',
    req.effective.contextWindow ?? '',
    req.effective.protocol ?? '',
    req.effective.temperature ?? '',
    JSON.stringify(req.config.approvalReview ?? {}),
    req.config.codeMode ? 'ptc' : 'native',
    // The file tools read their guard mode when they are built.
    req.config.fsGuard ?? 'warn',
    // Turning computer use on or off rebuilds the runtime, so its tools follow the switch.
    req.config.computerUse
      ? `computer:${req.config.computerDriverPath ?? ''}:${req.config.computerMaxScreenshots ?? ''}:${req.config.computerApproval ?? 'auto'}:${req.config.computerMarks === true ? 'marks' : ''}:${JSON.stringify(req.config.computerApps ?? {})}`
      : 'no-computer',
    req.agentType,
    req.permission,
    req.sandboxRequired ? 'sandbox-required' : '',
    // A box that paused and came back has a new link: the runtime is rebuilt on it.
    req.box ? `box:${req.box.identity}` : 'host',
    'auto',
  ].join('|')
}

export async function createResidentAgent(
  context: ServerContext,
  workspace: string,
  id: string,
  req: ResidentRunRequest,
): Promise<ResidentAgentEntry> {
  const key = runKey(workspace, id)
  const signature = residentSignature(req)
  const existing = context.residentAgents?.get(key)
  if (existing && existing.signature === signature) return existing
  if (existing) {
    await existing.dispose()
    context.residentAgents?.delete(key)
  }

  const runtime = await createResidentRuntime(workspace, req)
  let agent: LiveAgent
  let disposeAgent: () => Promise<void>
  try {
    const registry = (runtime.root as unknown as { agents: AgentRegistry }).agents
    const options: AgentCreationOptions = {
      file: req.sessions.backend(workspace, id),
      sessionId: id,
      id,
      mode: 'auto',
      llm: routedAdapter(req.route.adapterFor, adapterFromConfig(req.effective, req.apiKey)),
      ...(req.effective.contextWindow !== undefined ? { contextWindow: req.effective.contextWindow } : {}),
      // Long sessions compact themselves (see auto-compaction.ts).
      contextBudget: autoContextBudget({
        llm: () => compactionAdapter(req.effective, req.apiKey),
        ...(req.effective.contextWindow !== undefined ? { contextWindow: req.effective.contextWindow } : {}),
      }),
      manualStreaming: true,
    }
    // General sessions stay untyped, as they always have been.
    if (req.agentType !== 'general') options.agentType = req.agentType
    let handle: AgentHandle
    try {
      handle = await registry.resume(options)
    } catch (error) {
      if (!isAgentMetaMissing(error)) throw error
      handle = await registry.create(options)
    }
    agent = handle.agent
    disposeAgent = handle.dispose
  } catch (error) {
    await runtime.dispose()
    throw error
  }

  const entry: ResidentAgentEntry = {
    root: runtime.root,
    agent,
    registry: (runtime.root as unknown as { agents: AgentRegistry }).agents,
    tools: runtime.root.get('tools'),
    signature,
    dispose: async () => {
      await disposeAgent().catch(() => undefined)
      await runtime.dispose()
    },
  }
  context.residentAgents?.set(key, entry)
  return entry
}

export function isAgentMetaMissing(error: unknown): boolean {
  return error instanceof Error && error.message.includes('no agent session meta found')
}

export async function deliverQuestionSteer(
  session: SessionLog,
  steer: (input: { text: string }) => Promise<unknown>,
  request: PendingQuestionRequest,
  answers: QuestionAnswers,
): Promise<void> {
  const text = formatQuestionAnswer(request, answers)
  const delivered = (await session.read()).some(event => event.type === 'agent/inbox/spliced'
    && event.payload.target !== 'all' && event.payload.inserted?.some(message => message.content === text))
  if (!delivered) await steer({ text })
  await session.flush()
}

export function submissionId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value) ? value : undefined
}

export function recoveryField(events: readonly SessionEvent[]): { recovery?: { safe: boolean; uncertainCalls: string[] } } {
  const interrupted = findInterruptedTurn(events)
  return interrupted ? { recovery: { safe: interrupted.safe, uncertainCalls: interrupted.uncertainCalls } } : {}
}

export async function residentQuestionRequest(context: ServerContext, workspace: string, id: string): Promise<ResidentRunRequest> {
  const summary = await context.sessions.summary(workspace, id)
  const config = await readSystemConfig(context.configFile)
  const { effective, apiKey } = resolveSessionLlm(config, summary.model, summary.reasoningEffort)
  if (!apiKey) throw new HttpError(400, 'API key is not configured')
  const sandboxRequired = context.sandboxRequired?.(workspace) === true
  const permission = summary.permission ?? 'read-only'
  return {
    prompt: '', permission: sandboxRequired ? sandboxedPermission(permission) : permission, sessionId: id,
    ...(sandboxRequired ? { sandboxRequired: true } : {}),
    approvals: context.approvals, agentType: summary.agentType ?? 'general', goalMode: false,
    effective, apiKey, config, sandboxNetwork: sandboxNetworkFrom(context.configFile), resumeQueued: true,
    route: sessionModelRoute(context.sessions, context.configFile, workspace, id),
    sessions: context.sessions,
    processes: processesFor(context, workspace),
    ...(context.secrets ? { secrets: context.secrets } : {}),
    ...userMemoryOf(context, workspace),
    ...(context.ptcRuntime ? { ptcRuntime: context.ptcRuntime } : {}),
  }
}

function userMemoryOf(context: ServerContext, workspace: string): { userMemory?: MemoryFolder } {
  const userMemory = context.userMemory?.(workspace)
  return userMemory ? { userMemory } : {}
}

export async function runResidentTurn(
  context: ServerContext,
  res: ServerResponse,
  workspace: string,
  id: string,
  req: ResidentRunRequest,
): Promise<void> {
  const key = runKey(workspace, id)
  let markReady: (ready: boolean) => void = () => undefined
  const ready = new Promise<boolean>(resolveReady => { markReady = resolveReady })
  context.steeringReady.set(key, ready)
  const controller = new AbortController()
  context.activeRuns.set(key, controller)
  const stream = openRunStream(context, key, res)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders()
  const detachApproval = approvalsFor(context, key, res, stream)

  let ptcObservation: Fiber | undefined
  let compactionObservation: Fiber | undefined
  let editTracking: { session: SessionLog; startSeq: number; baseline: Awaited<ReturnType<typeof captureFileEditBaseline>> } | undefined
  let releaseWriteCapture: ReturnType<ToolsService['guard']> | undefined

  let box: BoxRun | undefined
  let residentRoot: Context | undefined
  try {
    box = await boxFor(context, workspace, id, req.accountId, controller.signal)
    if (box) req = { ...req, box }
    const entry = await ensureResidentAgent(context, workspace, id, req)
    residentRoot = entry.root
    ptcObservation = await observePtc(entry.root, id, event => {
      stream.emit(event)
    })
    const agent = entry.agent
    compactionObservation = await observeCompaction(entry.root, agent.session, event => {
      stream.emit(event)
    })
    editTracking = {
      session: agent.session,
      startSeq: (await agent.session.read()).at(-1)?.seq ?? 0,
      baseline: await captureFileEditBaseline(workspace),
    }
    const editBaseline = editTracking.baseline
    releaseWriteCapture = entry.tools.guard(async request => {
      if (request.name === 'write_file' || request.name === 'edit_file') {
        await captureWritePreimage(workspace, editBaseline, request.input)
      }
      return undefined
    })
    let goal = req.goalMode ? await readGoal(agent.session) : undefined
    if (req.goalMode && !goal) goal = await createGoal(agent.session, req.prompt)
    if (!req.resumeQueued) {
      await agent.followup({
        text: req.prompt,
        ...(req.attachments?.length ? { attachments: req.attachments } : {}),
        ...(req.requestId ? { requestId: req.requestId } : {}),
      })
    }
    while (true) {
      for await (const event of agent.runTurns(controller.signal)) {
        markReady(true)
        stream.emit(event)
      }
      if (!req.goalMode) break
      goal = await readGoal(agent.session)
      if (!goal || goal.status !== 'active') break
      if (controller.signal.aborted) {
        await changeGoal(agent.session, 'paused', 'Run cancelled by the user')
        break
      }
      const lastTurn = [...await agent.session.read()].reverse()
        .find(event => event.type === 'turn/end')
      if (lastTurn?.type === 'turn/end' && lastTurn.payload.finishReason !== 'stop') {
        await changeGoal(agent.session, 'blocked', `Agent turn ended: ${lastTurn.payload.finishReason ?? 'unknown'}`)
        break
      }
      const rounds = goal.rounds + 1
      if (rounds >= goal.maxRounds) {
        await writeGoal(agent.session, { ...goal, rounds, status: 'blocked', detail: 'Automatic round limit reached' })
        break
      }
      await writeGoal(agent.session, { ...goal, rounds })
      await agent.followup({ text: `<goal_round>\nObjective: ${JSON.stringify(goal.objective)}\nRound ${rounds + 1}/${goal.maxRounds}. Continue toward the objective using the current Session and Workspace. Call update_goal when complete, paused, or blocked.\n</goal_round>` })
    }
    await agent.session.flush()
    if (req.prompt) await autoNameSession(agent.session, adapterFromConfig(req.effective, req.apiKey))
    stream.emit({ type: 'done' })
  } catch (error) {
    stream.emit({ type: 'error', message: errorMessage(error) })
  } finally {
    await ptcObservation?.dispose()
    await compactionObservation?.dispose()
    await releaseWriteCapture?.()
    if (editTracking) {
      try {
        const edited = await editedFiles(workspace, editTracking.baseline,
          await editTracking.session.read(), editTracking.startSeq)
        if (edited.length) await editTracking.session.append('meta', { kind: 'files/edited', files: edited })
        await editTracking.session.flush()
      } catch {
        // A file summary must not prevent the run from closing.
      }
    }
    detachApproval()
    context.activeRuns.delete(key)
    stream.close()
    // Subagents outlive the turn that started them and run in the same box:
    // keep the lease until the last one settles, so the box never pauses under one.
    const subagents = residentRoot?.get('subagents', false)
    if (box && subagents) {
      const lease = box
      void subagents.settled().finally(() => lease.release())
    } else {
      box?.release()
    }
    markReady(false)
    context.steeringReady.delete(key)
    if (!res.destroyed && !res.writableEnded) res.end()
  }
}

export interface EnsurePlanForRunOptions {
  adapter: ReturnType<typeof openaiCompatAdapter>
  session: SessionLog
  messages: readonly ModelMessage[]
  signal?: AbortSignal
  emit: (event: Record<string, unknown>) => void
}

export async function ensurePlanForRun(options: EnsurePlanForRunOptions): Promise<Plan> {
  options.emit({ type: 'plan/start' })
  try {
    const plan = await generatePlan(options.adapter, options.messages, options.signal)
    await options.session.append('plan', planPayload(plan))
    options.emit({ type: 'plan/items', plan })
    for (const item of plan.items) {
      options.emit({ type: 'plan/item', item })
    }
    options.emit({ type: 'plan/done', plan })
    return plan
  } catch (error) {
    options.emit({ type: 'plan/error', message: errorMessage(error) })
    throw error
  }
}

export function planPayload(plan: Plan): PlanPayload {
  return {
    items: plan.items.map(item => ({
      id: item.id,
      title: item.title,
      status: item.status,
      ...(item.detail ? { detail: item.detail } : {}),
    })),
    status: plan.status,
    ...(plan.summary ? { summary: plan.summary } : {}),
  }
}

export async function handleCodingCommands(
  sessions: SessionStore,
  res: ServerResponse,
  workspace: string,
  id: string,
): Promise<void> {
  const summary = await sessions.summary(workspace, id)
  sendJson(res, 200, {
    commands: createSlashRegistry().list(),
    agentType: summary.agentType ?? 'general',
    mode: summary.mode ?? 'auto',
  })
}

export async function handleCodingSlash(
  sessions: SessionStore,
  req: IncomingMessage,
  res: ServerResponse,
  workspace: string,
  id: string,
): Promise<void> {
  const summary = await sessions.summary(workspace, id)
  if (summary.agentType !== 'coding') {
    sendError(res, 400, 'session is not a coding session')
    return
  }
  const body = await readJsonBody(req)
  const name = typeof body.name === 'string' && body.name.trim()
    ? body.name.trim()
    : ''
  if (!name) {
    sendError(res, 400, 'name is required')
    return
  }
  const args = Array.isArray(body.args)
    ? body.args.filter((arg): arg is string => typeof arg === 'string')
    : []
  if (name === '/skills' && (args[0] === 'create' || args[0] === 'install')
    && (summary.permission ?? 'read-only') === 'read-only') {
    sendError(res, 403, 'Skill creation and installation require workspace-write permission.')
    return
  }
  if (name === '/plan') {
    await sessions.patchMeta(workspace, id, { mode: 'plan' })
    const result: SlashCommandResult = { kind: 'text', text: 'Plan mode selected. Send a request to generate a plan.' }
    await appendSlashMeta(sessions, workspace, id, name, args, result)
    sendJson(res, 200, { result, mode: 'plan' })
    return
  }

  if (name === '/goal') {
    const result = await withCodingAgent(sessions, workspace, id, async (_coding, log): Promise<SlashCommandResult> => {
      const action = args[0]?.toLowerCase()
      if (!action) {
        return { kind: 'json', value: await readGoal(log) ?? { status: 'none' } }
      }
      if (args.length === 1 && action === 'clear') {
        await log.append('meta', { kind: 'goal/clear' })
        await log.append('meta/patch', { fields: ['mode'], mode: 'auto' })
        await log.flush()
        return { kind: 'text', text: 'Goal cleared.' }
      }
      if (args.length === 1 && (action === 'pause' || action === 'resume')) {
        const goal = await changeGoal(log, action === 'pause' ? 'paused' : 'active')
        if (action === 'resume') {
          await log.append('meta/patch', { fields: ['mode'], mode: 'goal' })
          await log.flush()
        }
        return { kind: 'json', value: goal }
      }
      const goal = await createGoal(log, args.join(' '))
      await log.append('meta/patch', { fields: ['mode'], mode: 'goal' })
      await log.flush()
      return { kind: 'json', value: goal }
    })
    await appendSlashMeta(sessions, workspace, id, name, args, result)
    sendJson(res, 200, { result, mode: (await sessions.summary(workspace, id)).mode ?? 'auto' })
    return
  }
  const result = await withCodingAgent(sessions, workspace, id, async (coding, sessionLog) => {
    const result: SlashCommandResult = await coding.runCommand(name, args)
    await sessionLog.append('meta', {
      kind: 'slash',
      command: name,
      args,
      result,
    })
    return result
  })
  sendJson(res, 200, { result, mode: (await sessions.summary(workspace, id)).mode ?? 'auto' })
}

export async function handleCodingSlashCandidates(
  sessions: SessionStore,
  req: IncomingMessage,
  res: ServerResponse,
  workspace: string,
  id: string,
): Promise<void> {
  const summary = await sessions.summary(workspace, id)
  if (summary.agentType !== 'coding') {
    sendError(res, 400, 'session is not a coding session')
    return
  }
  const body = await readJsonBody(req)
  const name = typeof body.name === 'string' && body.name.trim()
    ? body.name.trim()
    : ''
  if (!name) {
    sendError(res, 400, 'name is required')
    return
  }
  const candidates = await withCodingAgent(sessions, workspace, id, coding => coding.suggestCommand(name))
  sendJson(res, 200, { candidates })
}

export async function withCodingAgent<T>(
  sessions: SessionStore,
  workspace: string,
  id: string,
  run: (coding: CodingService, sessionLog: SessionLog) => Promise<T>,
): Promise<T> {
  const summary = await sessions.summary(workspace, id)
  const root = new Context()
  let fiber: { dispose: () => Promise<void> } | undefined
  try {
    await root.plugin(session, { file: sessions.backend(workspace, id) })
    await root.plugin(tools)
    const registry = root.get('tools')
    registry.guard(permissionGuard(summary.permission ?? 'read-only', runKey(workspace, id), new ApprovalBroker(), { workspace }))
    // A typed slash install URL is an explicit user request to read that source.
    // Model calls only have http_get when their runtime enables network tools.
    await root.plugin(builtinTools, {
      cwd: workspace,
      allowNetwork: true,
      disabled: ['read_file', 'write_file', 'edit_file', 'list_dir'],
    })
    fiber = await root.plugin(createCodingAgentPlugin({
      cwd: workspace,
      skills: true,
      mcp: true,
      planTools: true,
      ...(summary.mode ? { mode: summary.mode } : {}),
      setMode: async (next) => {
        const activeLog = root.get('session')
        await activeLog.append('meta/patch', { fields: ['mode'], mode: next })
        await activeLog.flush()
      },
    }))
    const coding = root.get('coding')
    const sessionLog = root.get('session')
    return await run(coding, sessionLog)
  } finally {
    await fiber?.dispose()
    await root.fiber.dispose()
  }
}

export async function handleStopRun(
  context: ServerContext,
  workspace: string,
  id: string,
): Promise<void> {
  const controller = context.activeRuns.get(runKey(workspace, id))
  if (!controller) throw new HttpError(409, 'session is not running')
  controller.abort({ type: 'user' })
}

export async function appendSlashMeta(
  sessions: SessionStore, workspace: string, id: string, name: string, args: string[], result: SlashCommandResult,
): Promise<void> {
  await withSessionLog(sessions, workspace, id, async log => {
    await log.append('meta', { kind: 'slash', command: name, args, result })
    await log.flush()
  })
}
