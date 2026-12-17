/**
 * HTTP client for the tnega server (`packages/cli/src/server.ts`). Shared by
 * the web app (same-origin, `baseUrl` empty) and the terminal UI (an
 * in-process server on a loopback port).
 */
import type {
  ComputerApprovalMode,
  ComputerTier,
  FsGuardMode,
  ModelRouteInput,
  ModelDiscovery,
  ModelDiscoveryInput,
  AgentType,
  ApprovalMode,
  ApprovalReviewerSettings,
  ProjectMemorySettings,
  MemoryDreamSettings,
  ConfigSnapshot,
  Permission,
  PendingQuestionRequest,
  QuestionAnswerItem,
  SecretInfo,
  AccountInfo,
  AdminOverview,
  AccountRole,
  AuthSession,
  InviteCode,
  SessionDetail,
  SessionEffort,
  SessionEvent,
  SessionSearchHit,
  SessionSummary,
  SlashCommand,
  SlashResult,
  StreamEvent,
  SubagentEntry,
  ImageAttachment,
  WorkspaceUsage,
  SessionContextReport,
  ContextInsights,
  CommandNetworkSettings,
  SandboxNetworkSupport,
  SandboxSetup,
  ComputerSetup,
  InsightsRange,
  ChatGptLoginState,
  FolderListing,
  HostInfo,
  SpeechFailureCode,
  SpeechStatus,
  SpeechTranscript,
} from './types.js'
import { TNEGA_PROTOCOL } from './types.js'
import type { LinkedServer } from './remote.js'

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function errorFrom(response: Response): Promise<ApiError> {
  let message = `${response.status} ${response.statusText}`.trim()
  try {
    const body = await response.json() as { error?: unknown }
    if (typeof body.error === 'string' && body.error) message = body.error
  } catch {
    // Non-JSON error bodies keep the status line.
  }
  return new ApiError(response.status, message)
}

/** A refused recording, with the recognizer's reason so the client can say what to do. */
export class SpeechRequestError extends ApiError {
  constructor(status: number, message: string, readonly code: SpeechFailureCode) {
    super(status, message)
  }
}

const SPEECH_FAILURES: readonly SpeechFailureCode[] = ['no-key', 'bad-key', 'no-balance', 'busy', 'too-long', 'bad-audio', 'unavailable']

function isSpeechFailure(value: unknown): value is SpeechFailureCode {
  return SPEECH_FAILURES.some(code => code === value)
}

export interface SessionPatch {
  approvalMode?: ApprovalMode
  title?: string
  agentType?: AgentType
  model?: string
  reasoningEffort?: SessionEffort
  permission?: Permission
}

export interface ConfigPatch {
  projectMemory?: ProjectMemorySettings
  memoryDream?: MemoryDreamSettings
  codeMode?: boolean
  /** Let the agent see and use apps on this computer. */
  computerUse?: boolean
  /** Ask about no app (`auto`) or once per app per session (`per-app`). */
  computerApproval?: ComputerApprovalMode
  /** How far the agent may go in each app; an empty object clears the list. */
  computerApps?: Record<string, ComputerTier>
  /** How strictly a file write must match what the Session already read. */
  fsGuard?: FsGuardMode
  /** Shell name or path; empty restores automatic detection. */
  shell?: string
  approvalReview?: ApprovalReviewerSettings & { apiKey?: string }
  apiKey?: string
  baseUrl?: string
  model?: string
  protocol?: '' | 'anthropic' | 'openai'
  reasoningEffort?: '' | 'low' | 'medium' | 'high'
  temperature?: number
  network?: { allowedHosts: string[]; proxy: string }
  /** `null` clears the command network rules. */
  sandbox?: { network: CommandNetworkSettings } | null
}

export interface BackgroundJob {
  id: string
  kind: string
  label: string
  status: 'running' | 'stopping' | 'completed' | 'failed' | 'killed'
  startedAt: number
  finishedAt?: number
  detail?: string
  reported: boolean
  /** Local URLs a background shell process printed. */
  urls?: string[]
  /** The workspace process behind a background shell job. */
  processId?: string
}

export interface BackgroundProcess {
  id: string
  command: string
  cwd: string
  startedAt: number
  pid?: number
  status: BackgroundJob['status']
  exitCode?: number | null
  urls: string[]
}

/** One row of the Files panel tree (`GET /api/files/tree`). */
export interface DirectoryEntry {
  name: string
  path: string
  type: 'dir' | 'file'
  size?: number
}

/** A workspace file opened in the editor; `content` is absent for binary or oversized files. */
export interface TextFile {
  path: string
  content?: string
  reason?: 'binary' | 'too-large'
  size: number
  mtimeMs: number
}

export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'

/** One file that differs from the last commit (`GET /api/changes`). */
export interface ChangedFile {
  path: string
  status: ChangeStatus
  previousPath?: string
  additions?: number
  deletions?: number
  binary?: boolean
}

export interface ChangeSummary {
  git: boolean
  branch?: string
  files: ChangedFile[]
  truncated?: boolean
}

/** Both sides of one changed file (`GET /api/changes/file`). */
export interface FileDiff {
  path: string
  status: ChangeStatus
  /** `null` when the file is new; absent for binary or oversized files. */
  original?: string | null
  /** `null` when the file was deleted. */
  modified?: string | null
  reason?: 'binary' | 'too-large'
}

export interface ClientOptions {
  /** Origin of the server, e.g. `http://127.0.0.1:4317`; empty for same-origin requests. */
  baseUrl?: string
  /** Defaults to the global `fetch`, looked up on every call so tests can stub it. */
  fetch?: typeof fetch
}

export interface RequestInit {
  method?: string
  body?: unknown
  signal?: AbortSignal | undefined
}

export function scoped(path: string, workspace: string, extra?: Record<string, string>): string {
  const query = new URLSearchParams({ workspace, ...extra })
  return `${path}?${query.toString()}`
}

export function createClient(options: ClientOptions = {}) {
  const base = (options.baseUrl ?? '').replace(/\/+$/, '')
  const doFetch = (input: string, init: globalThis.RequestInit): Promise<Response> =>
    (options.fetch ?? globalThis.fetch)(`${base}${input}`, init)

  async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { 'x-tnega-client': '1', 'x-tnega-protocol': String(TNEGA_PROTOCOL) }
    if (init.body !== undefined) headers['content-type'] = 'application/json'
    const response = await doFetch(path, {
      method: init.method ?? 'GET',
      headers,
      ...(init.signal ? { signal: init.signal } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    })
    if (!response.ok) throw await errorFrom(response)
    if (response.status === 204) return undefined as T
    return response.json() as Promise<T>
  }

  const api = {
    processes: (workspace: string, signal?: AbortSignal) =>
      call<{ processes: BackgroundProcess[] }>(scoped('/api/processes', workspace), { signal }),
    processOutput: (workspace: string, id: string, signal?: AbortSignal) =>
      call<{ process: BackgroundProcess; output: string; note?: string; hint?: string }>(scoped('/api/processes', workspace, { process_id: id }), { signal }),
    stopProcess: (workspace: string, id: string, signal?: AbortSignal) =>
      call<{ process: BackgroundProcess }>(scoped('/api/processes', workspace), { method: 'POST', body: { process_id: id, action: 'stop' }, signal }),
    config: () => call<ConfigSnapshot>('/api/config'),
    chatgptLogin: () => call<ChatGptLoginState>('/api/auth/chatgpt'),
    startChatgptLogin: () => call<{ url: string }>('/api/auth/chatgpt', { method: 'POST', body: {} }),
    signOutChatgpt: () => call<ChatGptLoginState>('/api/auth/chatgpt', { method: 'DELETE' }),
    /** Token use and estimated spend across a workspace's sessions. */
    usage: (workspace: string, signal?: AbortSignal) => call<WorkspaceUsage>(scoped('/api/usage', workspace), { signal }),
    /** What one session's context is made of, request by request. */
    context: (workspace: string, session: string, signal?: AbortSignal) => call<SessionContextReport>(scoped('/api/context', workspace, { session }), { signal }),
    /** Context and token use across a workspace's sessions over a range. */
    contextInsights: (workspace: string, range: InsightsRange, signal?: AbortSignal) => call<ContextInsights>(scoped('/api/context-insights', workspace, { range }), { signal }),
    /** Whether a better sandbox (Windows MXC) could be installed on this machine. */
    sandboxSetup: (signal?: AbortSignal) => call<SandboxSetup>('/api/sandbox/setup', { signal }),
    sandboxNetwork: (signal?: AbortSignal) => call<SandboxNetworkSupport>('/api/sandbox/network', { signal }),
    /** Whether this machine has the driver computer use needs. */
    computerSetup: (signal?: AbortSignal) => call<ComputerSetup>('/api/computer/setup', { signal }),
    workspacePrompt: (workspace: string, signal?: AbortSignal) => call<{ prompt: string }>(scoped('/api/workspace-prompt', workspace), { signal }),
    saveWorkspacePrompt: (workspace: string, prompt: string) => call<{ prompt: string }>(scoped('/api/workspace-prompt', workspace), { method: 'PUT', body: { prompt } }),
    /** Add or replace one chat model route. */
    discoverModels: (input: ModelDiscoveryInput, signal?: AbortSignal) =>
      call<ModelDiscovery>('/api/config/models/discover', { method: 'POST', body: input, signal }),
    saveModelRoute: (id: string, input: ModelRouteInput) =>
      call<ConfigSnapshot>(`/api/config/models/${encodeURIComponent(id)}`, { method: 'PUT', body: input }),
    removeModelRoute: (id: string) =>
      call<ConfigSnapshot>(`/api/config/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    saveConfig: async (patch: ConfigPatch): Promise<ConfigSnapshot> => {
      const saved = await call<ConfigSnapshot>('/api/config', { method: 'PUT', body: patch })
      if (patch.codeMode !== undefined && saved.config.codeMode !== patch.codeMode) {
        throw new ApiError(409, 'CodeMode 设置未保存：后端没有确认该设置，请重启或更新 Tnega 后端后重试。')
      }
      if (patch.computerUse !== undefined && saved.config.computerUse !== patch.computerUse) {
        throw new ApiError(409, '电脑操作设置未保存：后端没有确认该设置，请重启或更新 Tnega 后端后重试。')
      }
      if (patch.computerApproval !== undefined && saved.config.computerApproval !== patch.computerApproval) {
        throw new ApiError(409, '电脑操作设置未保存：后端没有确认该设置，请重启或更新 Tnega 后端后重试。')
      }
      if (patch.fsGuard !== undefined && saved.config.fsGuard !== patch.fsGuard) {
        throw new ApiError(409, '文件写入保护设置未保存：后端没有确认该设置，请重启或更新 Tnega 后端后重试。')
      }
      return saved
    },

    /** `defaultWorkspace` is where a session starts when no folder is chosen (a scratch folder in the tnega home). */
    workspaces: () => call<{ workspaces: string[]; defaultWorkspace?: string }>('/api/workspaces'),
    addWorkspace: (path: string) =>
      call<{ path: string; workspaces: string[] }>('/api/workspaces', { method: 'POST', body: { path } }),
    removeWorkspace: (path: string) =>
      call<{ workspaces: string[] }>('/api/workspaces', { method: 'DELETE', body: { path } }),
    /** Tnega servers this computer's host is linked to; a server itself answers 404. */
    servers: (signal?: AbortSignal) => call<{ servers: LinkedServer[] }>('/api/servers', { signal }),
    /** Link a server after it answers as tnega; it is not signed in yet. */
    linkServer: (url: string, label?: string) =>
      call<{ server: LinkedServer }>('/api/servers', { method: 'POST', body: { url, ...(label ? { label } : {}) } }),
    unlinkServer: (id: string) =>
      call<{ servers: LinkedServer[] }>(`/api/servers?${new URLSearchParams({ id }).toString()}`, { method: 'DELETE' }),
    /** Sign this computer in to a linked server; the host keeps the token. */
    signInServer: (id: string, login: string, password: string) =>
      call<{ server: LinkedServer }>('/api/servers/sign-in', { method: 'POST', body: { id, login, password } }),
    signOutServer: (id: string) =>
      call<{ server: LinkedServer }>('/api/servers/sign-out', { method: 'POST', body: { id } }),
    /** The host's speech recognizer: whether it can run now and what one recording may be. */
    speechStatus: (workspace: string, signal?: AbortSignal) => call<SpeechStatus>(scoped('/api/speech', workspace), { signal }),
    /** What the host is and which features serve this client (a folder dialog, a terminal, the browser). */
    info: (signal?: AbortSignal) => call<HostInfo>('/api/info', { signal }),
    /** Child folders on the host's machine; with no `path`, a host nobody signs in to starts at home. */
    folders: (path?: string, signal?: AbortSignal) =>
      call<FolderListing>(path ? scoped('/api/folders', path) : '/api/folders', { signal }),
    /** Make a folder inside `parent` on the host's machine. */
    createFolder: (parent: string, name: string) =>
      call<{ path: string }>(scoped('/api/folders', parent), { method: 'POST', body: { name } }),
    /** Ask the server to show a native folder picker; `path` is absent when cancelled. */
    folderPicker: () => call<{ path?: string }>('/api/folder-picker', { method: 'POST', body: {} }),

    sessions: (workspace: string) =>
      call<{ sessions: SessionSummary[] }>(scoped('/api/sessions', workspace)),
    /** Sessions whose messages contain `query`, newest match first; titles are matched by the caller. */
    searchSessions: (workspace: string, query: string, signal?: AbortSignal) =>
      call<{ hits: SessionSearchHit[] }>(scoped('/api/sessions/search', workspace, { q: query }), { signal }),
    createSession: (workspace: string, init: { title?: string; agentType?: AgentType } = {}) =>
      call<{ session: SessionSummary }>(scoped('/api/sessions', workspace), { method: 'POST', body: init }),
    /** One history window: omit page for the newest one. */
    session: (workspace: string, id: string, page: { beforeSeq?: number; maxMessages?: number } = {}) =>
      call<SessionDetail>(scoped(`/api/sessions/${id}`, workspace, {
        ...(page.beforeSeq !== undefined ? { beforeSeq: String(page.beforeSeq) } : {}),
        ...(page.maxMessages !== undefined ? { maxMessages: String(page.maxMessages) } : {}),
      })),
    jobs: (workspace: string, id: string, signal?: AbortSignal) =>
      call<{ jobs: BackgroundJob[] }>(scoped(`/api/sessions/${id}/jobs`, workspace), { signal }),
    jobOutput: (workspace: string, id: string, jobId: string, signal?: AbortSignal) =>
      call<{ job: BackgroundJob; output?: string }>(scoped(`/api/sessions/${id}/jobs`, workspace, { job_id: jobId }), { signal }),
    stopJob: (workspace: string, id: string, jobId: string, signal?: AbortSignal) =>
      call<{ job: BackgroundJob }>(scoped(`/api/sessions/${id}/jobs`, workspace), { method: 'POST', body: { job_id: jobId, action: 'stop' }, signal }),
    questions: (workspace: string, id: string, signal?: AbortSignal) =>
      call<{ questions: PendingQuestionRequest[] }>(scoped(`/api/sessions/${id}/questions`, workspace), { signal }),
    answerQuestions: (workspace: string, id: string, requestId: string, answers: QuestionAnswerItem[], signal?: AbortSignal) =>
      call<{ accepted: boolean; resumeQueued?: boolean }>(scoped(`/api/sessions/${id}/questions/${requestId}`, workspace), { method: 'POST', body: { answers }, signal }),
    /** Secrets of a session (names only), plus the ones saved for its workspace. */
    /**
     * Who is signed in. A local host has no sign-in and answers 404; a server
     * answers 401 until someone signs in.
     */
    authSession: (signal?: AbortSignal) => call<AuthSession>('/api/auth/session', { signal }),
    /** `device` names this browser or app in the person's device list. */
    signIn: (login: string, password: string, device?: string) =>
      call<{ account: AccountInfo }>('/api/auth/session', { method: 'POST', body: { login, password, ...(device ? { device } : {}) } }),
    signOut: () => call<{ signedOut: boolean }>('/api/auth/session', { method: 'DELETE' }),
    acceptInvite: (input: { code: string; login: string; name?: string; password: string; device?: string }) =>
      call<{ account: AccountInfo }>('/api/auth/invite', { method: 'POST', body: input }),
    changePassword: (current: string, next: string) =>
      call<{ changed: boolean }>('/api/auth/password', { method: 'PUT', body: { current, next } }),
    people: (signal?: AbortSignal) => call<{ users: AccountInfo[] }>('/api/auth/users', { signal }),
    invitePerson: (role: AccountRole) => call<InviteCode>('/api/auth/codes', { method: 'POST', body: { purpose: 'invite', role } }),
    updatePerson: (id: string, patch: { role?: AccountRole; disabled?: boolean }) =>
      call<{ user: AccountInfo }>(`/api/auth/users?${new URLSearchParams({ id }).toString()}`, { method: 'PATCH', body: patch }),
    adminOverview: (signal?: AbortSignal) => call<AdminOverview>('/api/admin/overview', { signal }),
    pauseBox: (id: string) => call<{ id: string }>(`/api/admin/boxes/pause?${new URLSearchParams({ id }).toString()}`, { method: 'POST' }),
    stopBox: (id: string) => call<{ id: string }>(`/api/admin/boxes/stop?${new URLSearchParams({ id }).toString()}`, { method: 'POST' }),
    revokeDevice: (accountId: string, id: string) =>
      call<{ revoked: string }>(`/api/admin/devices?${new URLSearchParams({ account: accountId, id }).toString()}`, { method: 'DELETE' }),
    secrets: (workspace: string, sessionId?: string, signal?: AbortSignal) =>
      call<{ secrets: SecretInfo[] }>(scoped('/api/secrets', workspace, sessionId ? { session: sessionId } : {}), { signal }),
    removeSecret: (workspace: string, name: string, sessionId?: string) =>
      call<{ secrets: SecretInfo[] }>(scoped('/api/secrets', workspace, { name, ...(sessionId ? { session: sessionId } : {}) }), { method: 'DELETE' }),
    patchSession: (workspace: string, id: string, patch: SessionPatch) =>
      call<{ summary: SessionSummary }>(scoped(`/api/sessions/${id}`, workspace), { method: 'PATCH', body: patch }),
    deleteSession: (workspace: string, id: string) =>
      call<void>(scoped(`/api/sessions/${id}`, workspace), { method: 'DELETE' }),
    forkSession: (workspace: string, id: string, messageId?: string) =>
      call<{ session: SessionSummary }>(scoped(`/api/sessions/${id}/fork`, workspace), {
        method: 'POST',
        body: messageId ? { messageId } : {},
      }),
    truncate: (workspace: string, id: string, messageId: string) =>
      call<{ summary: SessionSummary }>(scoped(`/api/sessions/${id}/truncate`, workspace), {
        method: 'POST',
        body: { messageId },
      }),
    compact: (workspace: string, id: string) =>
      call<{ summary: SessionSummary }>(scoped(`/api/sessions/${id}/compact`, workspace), { method: 'POST', body: {} }),
    /** Queue the continuation of a run the app stopped mid-turn; a resumed run then drains it. */
    recover: (workspace: string, id: string) =>
      call<{ resumeQueued: boolean }>(scoped(`/api/sessions/${id}/recover`, workspace), { method: 'POST', body: {} }),
    stop: (workspace: string, id: string) =>
      call<{ stopped: boolean }>(scoped(`/api/sessions/${id}/stop`, workspace), { method: 'POST', body: {} }),
    steer: (workspace: string, id: string, prompt: string, attachments: readonly ImageAttachment[] = [], requestId: string = crypto.randomUUID()) =>
      call<{ accepted: boolean }>(scoped(`/api/sessions/${id}/steer`, workspace), {
        method: 'POST', body: { prompt, requestId, ...(attachments.length ? { attachments } : {}) },
      }),
    /** `once` allows only this call, without keeping the scope the request offered. */
    approve: (workspace: string, id: string, approvalId: string, allow: boolean, once = false) =>
      call<{ accepted: boolean }>(scoped(`/api/sessions/${id}/approvals/${approvalId}`, workspace), {
        method: 'POST',
        body: { allow, ...(once ? { once } : {}) },
      }),
    subagents: (workspace: string, id: string) =>
      call<{ subagents: SubagentEntry[] }>(scoped(`/api/sessions/${id}/subagents`, workspace, { scope: 'descendants' })),
    subagent: (workspace: string, id: string) =>
      call<{ id: string; events: SessionEvent[] }>(scoped(`/api/subagents/${id}`, workspace)),

    slashCommands: (workspace: string, id: string) =>
      call<{ commands: SlashCommand[] }>(scoped(`/api/sessions/${id}/coding/commands`, workspace)),
    slashCandidates: (workspace: string, id: string, name: string) =>
      call<{ candidates: Array<{ command: string; args: string[]; label: string; detail?: string }> }>(scoped(`/api/sessions/${id}/coding/slash-candidates`, workspace), {
        method: 'POST',
        body: { name },
      }),
    fileTree: (workspace: string, path: string, signal?: AbortSignal) =>
      call<{ path: string; entries: DirectoryEntry[] }>(scoped('/api/files/tree', workspace, { path }), { signal }),
    readText: (workspace: string, path: string, signal?: AbortSignal) =>
      call<TextFile>(scoped('/api/files/text', workspace, { path }), { signal }),
    /** `mtimeMs` is the version the editor loaded; a newer change on disk fails with 409. */
    writeText: (workspace: string, path: string, content: string, mtimeMs?: number) =>
      call<TextFile>(scoped('/api/files/text', workspace, { path }), {
        method: 'PUT',
        body: { content, ...(mtimeMs !== undefined ? { mtimeMs } : {}) },
      }),
    /** Save a file dropped onto the message box into the workspace; `data` is base64. */
    uploadFile: (workspace: string, name: string, data: string) =>
      call<{ path: string; size: number }>(scoped('/api/files/upload', workspace), { method: 'POST', body: { name, data } }),
    searchFiles: (workspace: string, query: string, signal?: AbortSignal) =>
      call<{ files: string[] }>(scoped('/api/files/search', workspace, { q: query, limit: '30' }), { signal }),
    /** What differs in the workspace from the last commit. */
    changes: (workspace: string, signal?: AbortSignal) =>
      call<ChangeSummary>(scoped('/api/changes', workspace), { signal }),
    fileDiff: (workspace: string, path: string, signal?: AbortSignal) =>
      call<FileDiff>(scoped('/api/changes/file', workspace, { path }), { signal }),
    runSlash: (workspace: string, id: string, name: string, args: string[]) =>
      call<{ result: SlashResult }>(scoped(`/api/sessions/${id}/coding/slash`, workspace), {
        method: 'POST',
        body: { name, args },
      }),
  }

  /**
   * Turn one recording into text on the host that serves `workspace`. Nothing
   * is saved; the caller puts the text in the draft.
   */
  async function transcribe(workspace: string, audio: Blob, signal?: AbortSignal): Promise<SpeechTranscript> {
    const response = await doFetch(scoped('/api/speech/transcribe', workspace), {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'x-tnega-protocol': String(TNEGA_PROTOCOL), 'content-type': audio.type || 'audio/wav' },
      body: audio,
      ...(signal ? { signal } : {}),
    })
    const body: unknown = await response.json().catch(() => undefined)
    const error = body && typeof body === 'object' ? Reflect.get(body, 'error') : undefined
    const code = body && typeof body === 'object' ? Reflect.get(body, 'code') : undefined
    if (!response.ok) {
      const message = typeof error === 'string' && error ? error : `${response.status} ${response.statusText}`.trim()
      throw isSpeechFailure(code) ? new SpeechRequestError(response.status, message, code) : new ApiError(response.status, message)
    }
    const text = body && typeof body === 'object' ? Reflect.get(body, 'text') : undefined
    const durationMs = body && typeof body === 'object' ? Reflect.get(body, 'durationMs') : undefined
    if (typeof text !== 'string') throw new ApiError(502, 'speech recognition returned no text')
    return { text, ...(typeof durationMs === 'number' ? { durationMs } : {}) }
  }

  /** Raw bytes of a workspace file the agent produced (office documents, PDFs, images). */
  async function fetchWorkspaceFile(workspace: string, path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await doFetch(scoped('/api/files', workspace, { path }), {
      headers: { 'x-tnega-client': '1' },
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) throw await errorFrom(response)
    return response.blob()
  }

  /**
   * Start an Agent Run and feed each SSE frame to `onEvent` until the server
   * closes the stream. Aborting `signal` disconnects, which the server treats
   * as a user cancel.
   */
  async function streamRun(
    workspace: string,
    id: string,
    prompt: string,
    onEvent: (event: StreamEvent) => void,
    signal: AbortSignal,
    resumeQueued = false,
    attachments: readonly ImageAttachment[] = [],
    /** Same id on every retry of one submission, so the server admits it once. */
    requestId?: string,
  ): Promise<void> {
    const response = await doFetch(scoped(`/api/sessions/${id}/runs`, workspace), {
      method: 'POST',
      headers: {
        'x-tnega-client': '1',
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(resumeQueued
        ? { resumeQueued: true }
        : { prompt, ...(attachments.length ? { attachments } : {}), ...(requestId ? { requestId } : {}) }),
      signal,
    })
    if (!response.ok) throw await errorFrom(response)
    if (!response.body) throw new ApiError(0, 'stream response has no body')
    await readSse(response.body, onEvent)
  }

  /**
   * Follow the rest of a session's run after its stream was cut (the server
   * restarted, a gateway went away): the run's frames from now on if it is
   * still going, the turn picked up again if its node stopped, or `done` at
   * once when nothing is left. Frames from before the cut are not repeated.
   */
  async function attachRun(
    workspace: string,
    id: string,
    onEvent: (event: StreamEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await doFetch(scoped(`/api/sessions/${id}/attach`, workspace), {
      method: 'POST',
      // The server takes API writes only as JSON.
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', accept: 'text/event-stream' },
      body: '{}',
      signal,
    })
    if (!response.ok) throw await errorFrom(response)
    if (!response.body) throw new ApiError(0, 'stream response has no body')
    await readSse(response.body, onEvent)
  }

  /**
   * Ask a side question (`/btw`, the temporary chat) and feed the answer's
   * frames to `onEvent`. Nothing is saved and no run is touched; aborting
   * `signal` stops the answer.
   */
  async function streamSideChat(
    workspace: string,
    request: SideChatRequest,
    onEvent: (event: SideChatEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await doFetch(scoped('/api/side-chat', workspace), {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(request),
      signal,
    })
    if (!response.ok) throw await errorFrom(response)
    if (!response.body) throw new ApiError(0, 'stream response has no body')
    await readSse(response.body, event => {
      const side = sideChatEvent(event)
      if (side) onEvent(side)
    })
  }

  /** One spoken turn of voice mode: the talker's words as they come, and a hand-off when it gives work away. */
  async function streamVoiceTurn(
    workspace: string,
    request: VoiceTurnRequest,
    onEvent: (event: VoiceTurnEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await doFetch(scoped('/api/voice/turn', workspace), {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(request),
      signal,
    })
    if (!response.ok) throw await errorFrom(response)
    if (!response.body) throw new ApiError(0, 'stream response has no body')
    await readSse(response.body, event => {
      const voice = voiceTurnEvent(event)
      if (voice) onEvent(voice)
    })
  }

  /** Say `text` aloud: raw 16-bit mono PCM as it is made, and its rate. */
  async function speak(workspace: string, text: string, signal: AbortSignal, voice?: string): Promise<{ sampleRate: number; body: ReadableStream<Uint8Array> }> {
    const response = await doFetch(scoped('/api/speech/speak', workspace), {
      method: 'POST',
      headers: { 'x-tnega-client': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ text, ...(voice ? { voice } : {}) }),
      signal,
    })
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => undefined)
      const error = body && typeof body === 'object' ? Reflect.get(body, 'error') : undefined
      const code = body && typeof body === 'object' ? Reflect.get(body, 'code') : undefined
      const message = typeof error === 'string' && error ? error : `${response.status} ${response.statusText}`.trim()
      throw isSpeechFailure(code) ? new SpeechRequestError(response.status, message, code) : new ApiError(response.status, message)
    }
    if (!response.body) throw new ApiError(0, 'speech response has no body')
    return { sampleRate: Number(response.headers.get('x-sample-rate')) || 24_000, body: response.body }
  }

  return { api, call, fetchWorkspaceFile, transcribe, speak, streamRun, attachRun, streamSideChat, streamVoiceTurn }
}

/** A spoken turn: the spoken exchanges so far, the session it is part of, and whether its agent is working. */
export interface VoiceTurnRequest {
  turns: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>
  session?: string
  running?: boolean
  /** Sum up the work that just finished instead of answering. */
  report?: boolean
}

export type VoiceTurnEvent =
  | { type: 'voice/delta'; text: string }
  | { type: 'voice/handoff'; task: string }
  | { type: 'voice/done' }
  | { type: 'voice/error'; message: string }

/** The voice frame a parsed SSE frame carries, if it is one. */
export function voiceTurnEvent(frame: object): VoiceTurnEvent | undefined {
  const type = Reflect.get(frame, 'type')
  const text = Reflect.get(frame, 'text')
  const task = Reflect.get(frame, 'task')
  const message = Reflect.get(frame, 'message')
  if (type === 'voice/delta' && typeof text === 'string') return { type, text }
  if (type === 'voice/handoff' && typeof task === 'string') return { type, task }
  if (type === 'voice/done') return { type }
  if (type === 'voice/error' && typeof message === 'string') return { type, message }
  return undefined
}

/** A side question: the turns so far (the question last), and the session it is about. */
export interface SideChatRequest {
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>
  session?: string
  model?: string
}

export type SideChatEvent =
  | { type: 'side/delta'; text: string }
  | { type: 'side/done'; finishReason: string }
  | { type: 'side/error'; message: string }

/** The side-chat frame a parsed SSE frame carries, if it is one. */
export function sideChatEvent(frame: object): SideChatEvent | undefined {
  const type = Reflect.get(frame, 'type')
  const text = Reflect.get(frame, 'text')
  const finishReason = Reflect.get(frame, 'finishReason')
  const message = Reflect.get(frame, 'message')
  if (type === 'side/delta' && typeof text === 'string') return { type, text }
  if (type === 'side/done' && typeof finishReason === 'string') return { type, finishReason }
  if (type === 'side/error' && typeof message === 'string') return { type, message }
  return undefined
}

export type Client = ReturnType<typeof createClient>
export type Api = Client['api']

/** Feed each SSE frame of `body` to `onEvent` until the stream ends. */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (event: StreamEvent) => void): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const frames = buffer.split(/\r?\n\r?\n/)
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      const event = parseSseFrame(frame)
      if (event) onEvent(event)
    }
  }
  buffer += decoder.decode()
  const tail = parseSseFrame(buffer)
  if (tail) onEvent(tail)
}

export function parseSseFrame(frame: string): StreamEvent | undefined {
  let type: string | undefined
  let data = ''
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) type = line.slice(6).trim()
    else if (line.startsWith('data:')) data += line.slice(5).trimStart()
  }
  if (!data) return undefined
  try {
    const parsed: unknown = JSON.parse(data)
    if (!parsed || typeof parsed !== 'object') return undefined
    return (type ? { ...parsed, type } : parsed) as StreamEvent
  } catch {
    return undefined
  }
}
