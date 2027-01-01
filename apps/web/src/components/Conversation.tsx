import { PullRequestCard } from './github/PullRequestCard'
import { completionObserver, notifyDesktopWaiting } from '../lib/desktop-completion'
import { Check, ChevronDown, MoreHorizontal, PanelRight, X } from 'lucide-react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, ApiError, attachRun, serverApi, streamRun } from '../lib/api'
import { parseWorkspace } from '../lib/servers'
import { sessionLink } from '@tnega/client/session-link'
import { ComputerHint } from './ComputerHint'

import { MxcHint } from './MxcHint'
import { useHost } from '../lib/host'
import { WelcomeHero } from './Welcome'
import { SelectionAsk } from './SelectionAsk'
import { Snowfall } from './Snowfall'
import { copyToClipboard, errorText, folderName, useScrollPinning, useStableCallback } from '../lib/hooks'
import { inTitleBar } from '../lib/desktop-chrome'
import { confirmDialog } from '../lib/dialogs'
import { MAX_IMAGES_PER_MESSAGE } from '../lib/attachments'
import { base64FromFile } from '../lib/attached-files'
import { applyStream, beginRun, fromEvents, keepUnchanged, keepPendingSteers, noteSettingChange, noteSteer, settingChangeText, type Entry } from '../lib/timeline'
import type {
  AgentType,
  ConfigSnapshot,
  ContextUsage,
  PlanItem,
  PlanPayload,
  SessionDetail,
  SessionEvent,
  SessionPageRange,
  SessionRecovery,
  SessionSummary,
  SlashCommand,
  StreamEvent,
  ImageAttachment,
} from '../lib/types'
import { CLIENT_COMMANDS, asideQuestion, mergeCommands, parseCommand } from '../lib/completion'
import { useProcessView } from '../lib/process-view'
import { Composer, type RunSettings } from './Composer'
import type { ArgumentSuggestion } from './PromptBox'
import { Menu } from './Menu'
import { Bead, Signal } from './Signal'
import { Timeline, type TimelineActions, type TimelineAgent, type TimelineSky } from './Timeline'
import { QuestionPanel } from './QuestionPanel'
import { QueuedMessages, type QueuedMessage } from './QueuedMessages'
import { BackgroundJobs } from './BackgroundJobs'
import { LinkContext, type LinkHandlers } from '../lib/links'
import { insertIntoComposer, navigateBrowser } from '../lib/browser-live'
import { overviewOf, publishOverview } from '../lib/run-overview'

/** Transcript messages per history page; one page opens a long session. */
const HISTORY_PAGE = 50

/** Least time between two renders of a streaming run, in ms. */
const STREAM_FLUSH_MS = 80

const MOD = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'

export interface Approval {
  id: string
  tool: string
  input: string
  /** Set when a CodeMode script made the call. */
  via?: 'run_code'
  /** Set when allowing covers this scope for the rest of the Session. */
  grant?: { scope: string; label: string }
  /** Why the tool asks a person about this one call, e.g. what it could damage. */
  reason?: string
}

export const Conversation = memo(function Conversation({
  workspace,
  sessionId,
  config,
  draftSettings,
  onDraftSettingsChange,
  onSessionCreated,
  onSessionsChanged,
  onSessionDeleted,
  home,
  onOpenSettings,
  onConfigSaved,
  onOpenSubagent,
  onOpenFile,
  onOpenArtifact,
  onOpenPath,
  onOpenChange,
  onOpenPullRequest,
  onToggleWorkbench,
  onTemporaryChat,
  onAside,
  workbenchOpen = false,
  onBrowserActivity,
  sidebarOpen,
  onToggleSidebar,
  titleSlot,
  workspaceLabel,
}: {
  workspace: string
  sessionId: string | undefined
  config: ConfigSnapshot | undefined
  draftSettings: RunSettings
  onDraftSettingsChange: (patch: Partial<RunSettings>) => void
  onSessionCreated: (summary: SessionSummary) => void
  onSessionsChanged: () => void
  onSessionDeleted: (id: string) => void
  /** Home's folder and lists, under the composer of a new task (docs/design/app.md, "Home"). */
  home?: ReactNode
  onOpenSettings: () => void
  onConfigSaved?: (config: ConfigSnapshot) => void
  onOpenSubagent: (id: string, label: string) => void
  onOpenFile: (path: string) => void
  /** Open an artifact the agent published as a side-panel tab (docs/design/app.md, "Artifacts"). */
  onOpenArtifact?: (id: string, title: string) => void
  /** Open a workspace file a reply links to in the Workbench's Files view. */
  onOpenPath?: (path: string) => void
  /** Show one changed file in the Workbench's Changes view. */
  onOpenChange?: (path: string) => void
  /** Open the side panel's Pull request tab. */
  onOpenPullRequest?: () => void
  /** Show or hide the Workbench (files, changes, terminal, browser). */
  onToggleWorkbench?: () => void
  /** Opens a temporary chat in the side panel; offered in the header of a new session. */
  onTemporaryChat?: () => void
  /** `/btw`: ask on the side, in the temporary chat, about this session (when there is one). */
  onAside?: (question: string, session?: { id: string; title: string }) => void
  workbenchOpen?: boolean
  /** Files changed since the last commit, shown on the Workbench button. */
  changeCount?: number | undefined
  /** The agent started a browser tool: show the browser. */
  onBrowserActivity?: () => void
  sidebarOpen: boolean
  onToggleSidebar: () => void
  /** The desktop title-bar row over the open Workbench: the header actions move there. */
  titleSlot?: HTMLElement | null | undefined
  /** Quiet folder label shown after the session title; empty string hides it. */
  workspaceLabel?: string
}) {
  const onServer = useHost().server
  const [summary, setSummary] = useState<SessionSummary | undefined>()
  const [entries, setEntries] = useState<readonly Entry[]>([])
  const [context, setContext] = useState<ContextUsage | undefined>()
  const [plan, setPlan] = useState<PlanPayload | undefined>()
  const [commands, setCommands] = useState<SlashCommand[]>([])
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [startingDraft, setStartingDraft] = useState(false)
  const draftRunId = useRef(0)
  const [remoteRunning, setRemoteRunning] = useState(false)
  const [busy, setBusy] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [commandNotice, setCommandNotice] = useState<string>()
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [resumeVersion, setResumeVersion] = useState(0)
  const [processView, setProcessView] = useProcessView()
  const pendingResume = useRef<string | undefined>(undefined)
  const [recovery, setRecovery] = useState<SessionRecovery | undefined>()
  /** The newest transcript page: how much older history is left behind it. */
  const [page, setPage] = useState<SessionPageRange | undefined>()
  /** Transcript messages on screen: a reload asks for at least these, so older pages the reader opened stay. */
  const loadedMessages = useRef(0)
  /** Bumped whenever a read replaces the window, so an older page fetched against the old one is dropped. */
  const detailGeneration = useRef(0)
  const [loadingOlder, setLoadingOlder] = useState(false)
  /** The session (workspace and id) whose older page is in flight; polling that session waits for it so the page is not dropped. */
  const olderInFlight = useRef<string | undefined>(undefined)
  /**
   * Messages typed while a run goes, per session: they wait for the run to end
   * and go as the next prompt, unless steered into the run first.
   */
  const [queues, setQueues] = useState<Readonly<Record<string, readonly QueuedMessage[]>>>({})
  const queuesRef = useRef(queues)
  queuesRef.current = queues
  /** A run that just ended, and whether it ended on its own (not stopped, not failed). */
  const [settled, setSettled] = useState<{ id: string; natural: boolean; at: number } | undefined>()
  const stopRequested = useRef<string | undefined>(undefined)
  /** Sessions this view already continued on its own, so a failure is not retried in a loop. */
  const autoRecovered = useRef(new Set<string>())

  /** Session id that a local stream is currently writing into. */
  const streamingFor = useRef<string | undefined>(undefined)
  const abort = useRef<AbortController | undefined>(undefined)
  const queue = useRef<StreamEvent[]>([])
  /** Cancels the pending flush of streamed frames, when one is scheduled. */
  const frame = useRef<(() => void) | undefined>(undefined)
  const lastFlush = useRef(0)
  /** The session the entries state belongs to: a switch must never show another session history. */
  const entriesFor = useRef<string | undefined>(undefined)
  /** What is on screen right now; a late response for another session must not land here. */
  const shown = useRef<{ workspace: string; sessionId: string | undefined }>({ workspace, sessionId })
  shown.current = { workspace, sessionId }

  // A local run belongs to the session that started it. Another session is
  // neither live nor stoppable, and must not receive that run stream frames.
  const streamingHere = running && (streamingFor.current === sessionId || (startingDraft && sessionId === undefined))
  const live = streamingHere || remoteRunning

  // Settings lines in the transcript name a model the way the picker does.
  const modelNames = useRef<(id: string) => string>(id => id)
  modelNames.current = id => config?.models.find(model => model.id === id)?.name || id
  const toEntries = useCallback(
    (events: SessionDetail['events']) => fromEvents(events, { modelName: id => modelNames.current(id) }),
    [],
  )

  /** Show a one-off confirmation; it clears itself so the transcript stays clean. */
  const showNotice = useCallback((text: string, ms = 4000) => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
    setCommandNotice(text)
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = undefined
      setCommandNotice(undefined)
    }, ms)
  }, [])

  const clearNotice = useCallback(() => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
    noticeTimer.current = undefined
    setCommandNotice(undefined)
  }, [])

  useEffect(() => () => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
  }, [])

  // --- loading ------------------------------------------------------------

  const applyDetail = useCallback((detail: SessionDetail): boolean => {
    // A run finishing while the user reads another session reloads its own
    // history; that answer must not replace the transcript on screen.
    if (shown.current.sessionId !== detail.summary.id || shown.current.workspace !== workspace) return false
    const sameSession = entriesFor.current === detail.summary.id
    detailGeneration.current += 1
    entriesFor.current = detail.summary.id
    loadedMessages.current = countMessages(detail.events)
    setSummary(detail.summary)
    // Unchanged turns keep their objects, so only what the reload changed re-renders.
    const next = toEntries(detail.events)
    setEntries(current => sameSession
      ? keepUnchanged(current, detail.running ? keepPendingSteers(current, next) : next)
      : next)
    setPage(detail.page)
    setContext(detail.context)
    setPlan(latestPlan(detail.events))
    setRemoteRunning(detail.running && streamingFor.current !== detail.summary.id)
    setRecovery(detail.recovery)
    rememberDetail(detailKey(workspace, detail.summary.id), detail)
    return true
  }, [workspace, toEntries])

  const reload = useCallback(async (id: string) => {
    const maxMessages = entriesFor.current === id ? Math.max(HISTORY_PAGE, loadedMessages.current) : HISTORY_PAGE
    const detail = await api.session(workspace, id, { maxMessages })
    applyDetail(detail)
    return detail
  }, [workspace, applyDetail])

  useEffect(() => {
    setError(undefined)
    clearNotice()
    setApprovals([])
    if (pendingResume.current !== sessionId) pendingResume.current = undefined
    if (!sessionId) {
      draftRunId.current += 1
      setStartingDraft(false)
      entriesFor.current = undefined
      setLoading(false)
      setSummary(undefined)
      setEntries([])
      setContext(undefined)
      setPlan(undefined)
      setRemoteRunning(false)
      setRecovery(undefined)
      setPage(undefined)
      return
    }
    // This view already holds that session live transcript (our own send
    // started it); there is nothing to load over it. A switch back does load,
    // because the entries on screen belong to the session that was left.
    if (streamingFor.current === sessionId && entriesFor.current === sessionId) return
    draftRunId.current += 1
    setStartingDraft(false)
    if (entriesFor.current !== sessionId) {
      // A session viewed a moment ago shows at once from memory while the fresh
      // read is on its way; any other never shows the one that was left.
      const cached = recentDetails.get(detailKey(workspace, sessionId))
      if (cached) {
        // Only the transcript: whether it runs or needs recovering comes from the fresh read.
        const fresh: SessionDetail = { ...cached, running: false }
        delete fresh.recovery
        applyDetail(fresh)
      } else {
        entriesFor.current = undefined
        setEntries([])
        // Nothing of the session left stays: a settings change made while the read
        // is on its way must not land on it.
        setSummary(undefined)
        setContext(undefined)
        setPlan(undefined)
        setRecovery(undefined)
        setRemoteRunning(false)
        setPage(undefined)
      }
    }
    let cancelled = false
    setLoading(true)
    api.session(workspace, sessionId, { maxMessages: HISTORY_PAGE })
      .then(detail => {
        if (cancelled) return
        applyDetail(detail)
      })
      .catch(reason => {
        if (cancelled) return
        // A link to a Session this folder does not have (another workspace, or one
        // that was deleted) says so instead of showing the route's status line.
        if (reason instanceof ApiError && reason.status === 404) {
          setError(`No session ${sessionId} in this folder. It may belong to another workspace.`)
          return
        }
        setError(errorText(reason))
      })
      .finally(() => !cancelled && setLoading(false))
    return () => {
      cancelled = true
    }
  }, [workspace, sessionId, applyDetail, clearNotice])

  // Poll while a run started elsewhere (another tab, the CLI) is still going.
  useEffect(() => {
    if (!remoteRunning || !sessionId) return
    // One poll at a time: reading a long log can take longer than the interval, and
    // stacked reads would keep the host busy and replace the window out of order.
    let polling = false
    const timer = setInterval(() => {
      if (polling || olderInFlight.current === detailKey(workspace, sessionId)) return
      polling = true
      reload(sessionId).then(detail => {
        if (detail.running) return
        onSessionsChanged()
        setSettled({ id: sessionId, natural: stopRequested.current !== sessionId, at: Date.now() })
      }, () => {}).finally(() => { polling = false })
    }, 1500)
    return () => clearInterval(timer)
  }, [remoteRunning, sessionId, reload, onSessionsChanged])

  const agentType = summary?.agentType ?? draftSettings.agentType
  useEffect(() => {
    if (!sessionId || agentType !== 'coding') {
      setCommands([])
      return
    }
    let cancelled = false
    api.slashCommands(workspace, sessionId).then(r => !cancelled && setCommands(r.commands), () => {})
    return () => {
      cancelled = true
    }
  }, [workspace, sessionId, agentType])

  // --- settings -----------------------------------------------------------

  const defaultApproval = config?.config.approvalReview?.defaultMode
  const settings: RunSettings = useMemo(() => summary
    ? {
        agentType: summary.agentType ?? 'general',
        permission: summary.permission ?? 'read-only',
        approvalMode: summary.approvalMode ?? defaultApproval ?? 'manual',
        model: summary.model,
        reasoningEffort: summary.reasoningEffort ?? 'default',
      }
    : draftSettings, [summary, defaultApproval, draftSettings])

  // Client commands work everywhere; coding sessions add the agent's own (skills, MCP).
  const allCommands = useMemo(() => mergeCommands(commands), [commands])
  const models = config?.models
  const completeArgument = useCallback(async (name: string, query: string): Promise<ArgumentSuggestion[]> => {
    const needle = query.toLowerCase()
    if (name === '/codemode') return [
      { value: 'on', label: 'on', detail: 'Enable CodeMode (PTC)' },
      { value: 'off', label: 'off', detail: 'Disable CodeMode' },
    ].filter(item => item.value.startsWith(needle))
    if (name === '/model') {
      return (models ?? [])
        .filter(model => !needle || model.id.toLowerCase().includes(needle) || (model.name ?? '').toLowerCase().includes(needle))
        .map(model => ({ value: model.id, label: model.name || model.id, detail: model.id }))
    }
    if (!sessionId) return []
    const { candidates } = await api.slashCandidates(workspace, sessionId, name)
    return candidates
      .filter(candidate => !needle || candidate.label.toLowerCase().includes(needle))
      .map(candidate => ({ value: candidate.args.join(' '), label: candidate.label, ...(candidate.detail ? { detail: candidate.detail } : {}) }))
  }, [models, sessionId, workspace])
  const searchFiles = useCallback(async (query: string) => (await api.searchFiles(workspace, query)).files, [workspace])
  const attachFile = useCallback(async (file: File) => (await api.uploadFile(workspace, file.name, await base64FromFile(file))).path, [workspace])

  const changeSettings = async (patch: Partial<RunSettings>) => {
    if (!summary) {
      onDraftSettingsChange(patch)
      return
    }
    // Persist agent type / permission choices as defaults for new sessions too.
    onDraftSettingsChange({
      ...(patch.agentType ? { agentType: patch.agentType } : {}),
      ...(patch.permission ? { permission: patch.permission } : {}),
      ...(patch.approvalMode ? { approvalMode: patch.approvalMode } : {}),
    })
    try {
      const { model, ...rest } = patch
      const body = { ...rest, ...(model ? { model } : {}) }
      if (!Object.keys(body).length) return
      const result = await api.patchSession(workspace, summary.id, body)
      setSummary(result.summary)
      // A change after the conversation started leaves a line in the transcript
      // (the durable log has the same line on reload). While a turn runs, the
      // step in flight keeps its settings; the next one uses the new ones.
      const text = settingChangeText({
        ...(model && model !== settings.model ? { model } : {}),
        ...(patch.reasoningEffort && patch.reasoningEffort !== settings.reasoningEffort ? { reasoningEffort: patch.reasoningEffort } : {}),
        ...(patch.permission && patch.permission !== settings.permission ? { permission: patch.permission } : {}),
        ...(patch.approvalMode && patch.approvalMode !== settings.approvalMode ? { approvalMode: patch.approvalMode } : {}),
      }, modelNames.current)
      if (text) {
        setEntries(current => current.some(entry => entry.kind === 'agent')
          ? noteSettingChange(current, `setting-${Date.now()}`, text, live)
          : current)
      }
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  // --- running ------------------------------------------------------------

  const flush = useCallback(() => {
    frame.current = undefined
    lastFlush.current = performance.now()
    const events = queue.current
    if (!events.length) return
    queue.current = []
    const owner = streamingFor.current
    // A frame belongs to the session that produced it; a view showing any other
    // session - a new one without an id yet included - must not receive it.
    if (owner !== undefined && shown.current.sessionId !== owner) return
    setEntries(current => events.reduce(applyStream, current))
  }, [])

  const onBrowserActivityRef = useRef(onBrowserActivity)
  onBrowserActivityRef.current = onBrowserActivity
  const onStreamEvent = useCallback((event: StreamEvent, owner: string) => {
    // A frame, an approval or a plan belongs to the run that produced it: the
    // run in flight may have been started in another session than the one on
    // screen (or than the newest one, when a new session was started over it).
    if (owner !== streamingFor.current || shown.current.sessionId !== owner) return
    switch (event.type) {
      case 'approval/request':
        notifyDesktopWaiting(event.id)
        setApprovals(list => [...list, { id: event.id, tool: event.tool, input: event.input, ...(event.via ? { via: event.via } : {}), ...(event.grant ? { grant: event.grant } : {}), ...(event.reason ? { reason: event.reason } : {}) }])
        return
      case 'plan/start':
        setPlan({ items: [], status: 'pending' })
        return
      case 'plan/items':
      case 'plan/done':
        setPlan(event.plan)
        return
      case 'plan/item':
        setPlan(current => current && {
          ...current,
          items: current.items.map(item => item.id === event.item.id ? event.item : item),
        })
        break
      case 'tool/start':
        if (event.call.name.startsWith('browser_')) onBrowserActivityRef.current?.()
        break
      default:
        break
    }
    queue.current.push(event)
    if (frame.current) return
    // A long reply re-renders its markdown on every flush; a few flushes a
    // second read as smooth streaming and leave the page free for typing.
    const wait = Math.max(0, lastFlush.current + STREAM_FLUSH_MS - performance.now())
    let paint: number | undefined
    const timer = setTimeout(() => { paint = requestAnimationFrame(flush) }, wait)
    frame.current = () => {
      clearTimeout(timer)
      if (paint !== undefined) cancelAnimationFrame(paint)
    }
  }, [flush])

  useEffect(() => () => {
    frame.current?.()
    abort.current?.abort()
  }, [])

  const run = useCallback(async (id: string, prompt: string, base: readonly Entry[], resumeQueued = false, images: readonly ImageAttachment[] = [], reuseOptimistic = false) => {
    const controller = new AbortController()
    const notifyCompletion = completionObserver(controller.signal)
    abort.current = controller
    streamingFor.current = id
    // This view is showing the session the run writes into, even before the
    // parent re-renders with the id of the session it just created.
    shown.current = { workspace, sessionId: id }
    setRunning(true)
    setError(undefined)
    entriesFor.current = id
    setEntries(resumeQueued || reuseOptimistic ? base : beginRun(base, prompt, Date.now(), images))
    // One id for every attempt below: a retry never queues the same message twice.
    const requestId = resumeQueued ? undefined : crypto.randomUUID()
    if (stopRequested.current === id) stopRequested.current = undefined
    let natural = false
    let failed = false
    // Whether the stream started, and whether its last frame arrived.
    let received = false
    let ended = false
    const handle = (event: StreamEvent): void => {
      received = true
      if (event.type === 'done' || event.type === 'error') ended = true
      if (event.type === 'error') failed = true
      notifyCompletion(event)
      onStreamEvent(event, id)
    }
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await streamRun(workspace, id, prompt, handle, controller.signal, resumeQueued, images, requestId)
          break
        } catch (reason) {
          // A previous run can take a moment to release the session.
          if (reason instanceof ApiError && reason.status === 409 && attempt < 10 && !controller.signal.aborted) {
            await new Promise(resolve => setTimeout(resolve, 400))
            continue
          }
          // Cut mid-stream (the server restarted, its gateway went away): follow the rest below.
          if (received && !(reason instanceof ApiError) && !controller.signal.aborted) break
          throw reason
        }
      }
      for (let retry = 1; received && !ended && retry <= 3 && !controller.signal.aborted; retry += 1) {
        await new Promise(resolve => setTimeout(resolve, retry * 1000))
        if (controller.signal.aborted) break
        try {
          await attachRun(workspace, id, handle, controller.signal)
        } catch (reason) {
          // Nothing to follow there (or no such session): the reload below shows what was saved.
          if (reason instanceof ApiError && reason.status !== 409 && reason.status < 500) break
        }
      }
      // A stream whose end never arrived did not finish on its own, as far as this view knows.
      natural = !failed && stopRequested.current !== id && (ended || !received)
    } catch (reason) {
      if (!controller.signal.aborted) setError(errorText(reason))
    } finally {
      // A newer run may own the view's live state by now; only the run that
      // owns it may settle it and close its own transcript.
      if (streamingFor.current === id) {
        frame.current?.()
        flush()
        streamingFor.current = undefined
        abort.current = undefined
        setApprovals([])
        setRunning(false)
      }
      await reload(id).catch(() => {})
      onSessionsChanged()
      setSettled({ id, natural, at: Date.now() })
    }
  }, [workspace, onStreamEvent, flush, reload, onSessionsChanged])

  // A run the app stopped mid-turn: queue its continuation, then drain it like any resumed run.
  const resumeInterrupted = useCallback(async (id: string) => {
    setRecovery(undefined)
    try {
      const { resumeQueued } = await api.recover(workspace, id)
      if (resumeQueued) {
        pendingResume.current = id
        setResumeVersion(version => version + 1)
      }
    } catch (reason) {
      setError(errorText(reason))
    }
  }, [workspace])

  useEffect(() => {
    if (!sessionId || !recovery?.safe || live || autoRecovered.current.has(sessionId)) return
    autoRecovered.current.add(sessionId)
    showNotice('Continuing the run that stopped when the app closed.', 6000)
    void resumeInterrupted(sessionId)
  }, [sessionId, recovery, live, resumeInterrupted])

  useEffect(() => {
    if (live || streamingFor.current || pendingResume.current !== sessionId || !sessionId) return
    pendingResume.current = undefined
    void run(sessionId, '', entries, true)
  }, [live, sessionId, resumeVersion, entries, run])

  /** Runs a command the UI handles itself; returns undefined when `text` is not one. */
  const runClientCommand = async (text: string): Promise<boolean | undefined> => {
    const parsed = parseCommand(text)
    const spec = parsed && CLIENT_COMMANDS.find(command => command.name === parsed.name)
    if (!parsed || !spec) return undefined
    const { name, rest } = parsed
    if (name === '/codemode') {
      const option = rest.trim().toLowerCase()
      if (option && option !== 'on' && option !== 'off') {
        setError('Use /codemode on or /codemode off.')
        return false
      }
      try {
        setBusy('Saving CodeMode…')
        const remoteServer = parseWorkspace(workspace).server
        const saved = await (remoteServer ? serverApi(remoteServer) : api).saveConfig({ codeMode: option !== 'off' })
        onConfigSaved?.(saved)
        showNotice(saved.config.codeMode ? 'CodeMode enabled (PTC).' : 'CodeMode disabled.')
        return true
      } catch (reason) {
        setError(errorText(reason))
        return false
      } finally { setBusy(undefined) }
    }
    if (name === '/model') {
      const needle = rest.toLowerCase()
      const model = (models ?? []).find(each => each.id.toLowerCase() === needle || (each.name ?? '').toLowerCase() === needle)
      if (!model) {
        setError(rest ? `No model called "${rest}". Type /model and a space to pick one.` : 'Type /model and a space to pick a model.')
        return false
      }
      await changeSettings({ model: model.id })
      return true
    }
    if (name === '/compact') {
      if (!sessionId) {
        setError('There is nothing to compact yet.')
        return false
      }
      await compact()
      return true
    }
    if (name === '/rename') {
      if (!sessionId || !rest) {
        setError(sessionId ? 'Give the new title after /rename.' : 'Start the conversation before renaming it.')
        return false
      }
      await rename(rest)
      return true
    }
    return undefined
  }

  /** The session a running agent writes into, when one is running here. */
  const liveSession = (): string | undefined => streamingHere ? streamingFor.current : remoteRunning ? sessionId : undefined

  const setQueue = (id: string, update: (items: readonly QueuedMessage[]) => readonly QueuedMessage[]) => {
    setQueues(current => {
      const next = update(current[id] ?? [])
      const rest = Object.fromEntries(Object.entries(current).filter(([key]) => key !== id))
      return next.length ? { ...rest, [id]: next } : rest
    })
  }

  /**
   * `/btw question`: goes to the temporary chat, never into this session, and
   * never waits for or interrupts the run. Undefined when `text` is not one.
   */
  const aside = (text: string, images: readonly ImageAttachment[]): boolean | undefined => {
    const question = asideQuestion(text)
    if (question === undefined || !onAside) return undefined
    if (images.length) {
      setError('A /btw question cannot carry images yet. Send them without /btw.')
      return false
    }
    setError(undefined)
    onAside(question, sessionId ? { id: sessionId, title: summary?.title ?? 'This session' } : undefined)
    return true
  }

  /** Hand a message to the running agent now; it reads it at its next step. */
  const steer = async (text: string, images: readonly ImageAttachment[] = []): Promise<boolean> => {
    const asked = aside(text, images)
    if (asked !== undefined) return asked
    const id = liveSession()
    if (!id) return send(text, [...images])
    setError(undefined)
    try {
      await api.steer(workspace, id, text, images)
      if (shown.current.sessionId === id) setEntries(current => noteSteer(current, text, Date.now(), images))
      showNotice('Steering sent. The agent will read it at the next step.')
      return true
    } catch (reason) {
      setError(errorText(reason))
      return false
    }
  }

  const sendQueued = async (item: QueuedMessage): Promise<void> => {
    const id = liveSession() ?? sessionId
    if (!id) return
    setQueue(id, items => items.filter(each => each.id !== item.id))
    const sent = liveSession() ? await steer(item.text, item.images) : await send(item.text, item.images)
    if (!sent) setQueue(id, items => [item, ...items])
  }

  const send = async (text: string, images: ImageAttachment[] = []): Promise<boolean> => {
    const asked = aside(text, images)
    if (asked !== undefined) return asked
    if (startingDraft && !sessionId) return false
    setError(undefined)
    const liveId = liveSession()
    if (liveId) {
      // Queued by default: it goes once this run ends, or now with "Steer now".
      setQueue(liveId, items => [...items, { id: crypto.randomUUID(), text, images }])
      return true
    }
    if (!images.length) {
      const parsed = parseCommand(text)
      if (parsed && CLIENT_COMMANDS.some(command => command.name === parsed.name)) {
        const handled = await runClientCommand(text)
        if (handled !== undefined) return handled
      }
    }
    return sendPrompt(text, settings, images)
  }

  const sendPrompt = async (text: string, settings: RunSettings, images: ImageAttachment[] = []): Promise<boolean> => {
    let id = sessionId
    const slash = parseCommand(text)
    const isServerSlash = Boolean(slash && !images.length && settings.agentType === 'coding' && allCommands.some(command => command.source === 'server' && command.name === slash.name))
    if (!id && !isServerSlash) {
      // Paint the optimistic message bubble and live Thinking line on frame 1 and return
      // true immediately so PromptBox clears the draft and switches to Stop right away
      // while session creation and settings patching run in the background.
      const token = ++draftRunId.current
      const optimisticBase = beginRun([], text, Date.now(), images)
      entriesFor.current = undefined
      streamingFor.current = undefined
      shown.current = { workspace, sessionId: undefined }
      setStartingDraft(true)
      setRunning(true)
      setError(undefined)
      setEntries(optimisticBase)
      void (async () => {
        try {
          const created = (await api.createSession(workspace, { agentType: settings.agentType })).session
          const patch = {
            approvalMode: settings.approvalMode ?? 'manual',
            ...(settings.permission !== 'read-only' ? { permission: settings.permission } : {}),
            ...(settings.model ? { model: settings.model } : {}),
            ...(settings.reasoningEffort !== 'default' ? { reasoningEffort: settings.reasoningEffort } : {}),
          }
          const session = Object.keys(patch).length ? (await api.patchSession(workspace, created.id, patch)).summary : created
          if (draftRunId.current !== token || shown.current.workspace !== workspace || shown.current.sessionId !== undefined) {
            return
          }
          const createdId = session.id
          streamingFor.current = createdId
          entriesFor.current = createdId
          shown.current = { workspace, sessionId: createdId }
          setStartingDraft(false)
          setSummary(session)
          onSessionCreated(session)
          void run(createdId, text, optimisticBase, false, images, true)
        } catch (reason) {
          if (draftRunId.current === token && shown.current.workspace === workspace && shown.current.sessionId === undefined) {
            setStartingDraft(false)
            setRunning(false)
            setEntries([])
            entriesFor.current = undefined
            streamingFor.current = undefined
            setError(errorText(reason))
            if (text || images.length) insertIntoComposer({ ...(text ? { text } : {}), ...(images.length ? { images } : {}) })
          }
        }
      })()
      return true
    }
    try {
      if (!id) {
        setBusy('Starting session…')
        const created = (await api.createSession(workspace, { agentType: settings.agentType })).session
        const patch = {
          approvalMode: settings.approvalMode ?? 'manual',
          ...(settings.permission !== 'read-only' ? { permission: settings.permission } : {}),
          ...(settings.model ? { model: settings.model } : {}),
          ...(settings.reasoningEffort !== 'default' ? { reasoningEffort: settings.reasoningEffort } : {}),
        }
        const session = Object.keys(patch).length ? (await api.patchSession(workspace, created.id, patch)).summary : created
        id = session.id
        streamingFor.current = id
        entriesFor.current = id
        shown.current = { workspace, sessionId: id }
        setSummary(session)
        onSessionCreated(session)
      }
      if (isServerSlash && slash) {
        setBusy(`Running ${slash.name}…`)
        await api.runSlash(workspace, id, slash.name, slash.rest ? slash.rest.split(/\s+/) : [])
        await reload(id)
        onSessionsChanged()
        return true
      }
    } catch (reason) {
      setError(errorText(reason))
      streamingFor.current = undefined
      return false
    } finally {
      setBusy(undefined)
    }
    void run(id, text, sessionId ? entries : [], false, images)
    return true
  }

  const stop = async () => {
    if (startingDraft && !sessionId) {
      draftRunId.current += 1
      setStartingDraft(false)
      setRunning(false)
      setEntries([])
      entriesFor.current = undefined
      streamingFor.current = undefined
      return
    }
    const id = streamingHere ? streamingFor.current : sessionId
    if (!id) return
    stopRequested.current = id
    const controller = abort.current
    try {
      await api.stop(workspace, id)
    } catch {
      // Falling back to disconnecting is enough to cancel the run.
    }
    setTimeout(() => controller?.abort(), 2500)
    if (remoteRunning) void reload(id)
  }

  // A run that ended on its own takes its queue as the next prompt; a stopped or
  // failed one leaves it waiting, since what was queued may no longer apply.
  const sendRef = useRef(send)
  sendRef.current = send
  useEffect(() => {
    if (!settled || settled.id !== sessionId || live) return
    const items = queuesRef.current[settled.id] ?? []
    setSettled(undefined)
    if (!items.length) return
    if (!settled.natural) {
      showNotice('Your queued messages are waiting: send, edit or remove them.', 6000)
      return
    }
    const id = settled.id
    setQueue(id, () => [])
    const text = items.map(item => item.text).filter(Boolean).join('\n\n')
    const images = items.flatMap(item => item.images).slice(0, MAX_IMAGES_PER_MESSAGE)
    void sendRef.current(text, images).then(sent => {
      if (!sent) setQueue(id, current => [...items, ...current])
    })
  }, [settled, sessionId, live, showNotice])

  const resend = async (entryId: string, text: string) => {
    if (!sessionId || live) return
    try {
      setBusy('Rewinding…')
      await api.truncate(workspace, sessionId, entryId)
      const detail = await reload(sessionId)
      setBusy(undefined)
      void run(sessionId, text, toEntries(detail.events))
    } catch (reason) {
      setBusy(undefined)
      setError(errorText(reason))
    }
  }

  const fork = async (messageId?: string) => {
    if (!sessionId) return
    try {
      const { session } = await api.forkSession(workspace, sessionId, messageId)
      onSessionCreated(session)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const compact = async () => {
    if (!sessionId) return
    try {
      setBusy('Compacting context…')
      await api.compact(workspace, sessionId)
      await reload(sessionId)
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setBusy(undefined)
    }
  }

  const rename = async (title: string) => {
    if (!sessionId || !title.trim()) return
    try {
      const result = await api.patchSession(workspace, sessionId, { title: title.trim() })
      setSummary(result.summary)
      onSessionsChanged()
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  /** Set when a reload made an older page stale, so the fill effect asks again. */
  const droppedOlder = useRef(false)
  /** Prepend the page before the window on screen, holding the reader in place. */
  const loadOlder = async () => {
    if (!sessionId || !page?.hasMore || loadingOlder) return
    const element = scroller.current
    const id = sessionId
    const generation = detailGeneration.current
    setLoadingOlder(true)
    const key = detailKey(workspace, id)
    olderInFlight.current = key
    try {
      const detail = await api.session(workspace, id, { beforeSeq: page.beforeSeq, maxMessages: HISTORY_PAGE })
      // The reader may have switched sessions or workspaces while the page was in flight.
      if (shown.current.sessionId !== id || shown.current.workspace !== workspace) return
      // A reload replaced the window meanwhile (a run ended, a remote run was polled): this
      // page may no longer join it. Drop it; the fill effect asks again from the new window.
      if (detailGeneration.current !== generation) {
        droppedOlder.current = true
        return
      }
      // Measured now, not before the request: the reader may have scrolled while it ran.
      const anchor = element ? readingAnchor(element) : undefined
      const older = toEntries(detail.events)
      loadedMessages.current += countMessages(detail.events)
      setEntries(current => [...older, ...current])
      setPage(detail.page)
      // Keep what the reader was looking at where they left it. The browser's
      // own scroll anchoring may already have done so; measuring the element
      // itself keeps this right either way.
      if (element && anchor) pendingAnchor.current = { element, ...anchor }
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      if (olderInFlight.current === key) olderInFlight.current = undefined
      setLoadingOlder(false)
    }
  }

  const remove = async () => {
    if (!sessionId) return
    if (!await confirmDialog({
      title: 'Delete session?',
      message: `“${summary?.title || 'This session'}” will be deleted. This can't be undone.`,
      confirmLabel: 'Delete',
      danger: true,
    })) return
    try {
      await api.deleteSession(workspace, sessionId)
      onSessionDeleted(sessionId)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const answer = async (approval: Approval, allow: boolean, once = false) => {
    const id = streamingHere ? streamingFor.current : sessionId
    if (!id) return
    setApprovals(list => list.filter(item => item.id !== approval.id))
    try {
      await api.approve(workspace, id, approval.id, allow, once)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  // --- scrolling ----------------------------------------------------------

  const { scroller, showJump, onScroll, jump, pinToEnd } = useScrollPinning()
  const pendingAnchor = useRef<{ element: HTMLElement; node: Element; offset: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const pending = pendingAnchor.current
    if (!pending) return
    pendingAnchor.current = undefined
    if (!pending.node.isConnected) return
    const drift = pending.node.getBoundingClientRect().top - pending.element.getBoundingClientRect().top - pending.offset
    if (drift) pending.element.scrollTop += drift
  }, [entries])
  useEffect(() => { pinToEnd() }, [sessionId, pinToEnd])

  // Older history loads when the reader reaches the top, not on a button. A page
  // that does not fill the viewport has no scroll event to wait for, so it keeps
  // filling until the transcript can scroll or the history ends. A reader still at
  // the top asks again too, so a page dropped by a reload does not wait for a scroll.
  const loadOlderRef = useRef(loadOlder)
  loadOlderRef.current = loadOlder
  useEffect(() => {
    const element = scroller.current
    if (!element || !page?.hasMore || loadingOlder) return
    const fits = element.scrollHeight > 0 && element.scrollHeight <= element.clientHeight + 1
    const retry = droppedOlder.current && element.scrollTop <= 96
    droppedOlder.current = false
    if (fits || retry) {
      void loadOlderRef.current()
    }
  }, [entries.length, page, loadingOlder])

  const onScrollWithPaging = (event: React.UIEvent<HTMLDivElement>) => {
    onScroll()
    if (event.currentTarget.scrollTop <= 96) void loadOlderRef.current()
  }

  // --- render -------------------------------------------------------------

  // The Timeline and each of its turns are memoized: props that keep their
  // identity across renders let a streamed frame re-render only the live turn,
  // instead of every message (and its markdown) in a long session.
  const actionsRef = useRef({ resend, fork, onOpenSubagent, onOpenFile, onOpenArtifact, onOpenChange, send })
  useLayoutEffect(() => {
    actionsRef.current = { resend, fork, onOpenSubagent, onOpenFile, onOpenArtifact, onOpenChange, send }
  })
  const canOpenChange = Boolean(onOpenChange)
  const timelineActions = useMemo<TimelineActions>(() => ({
    onEdit: (entryId, text) => void actionsRef.current.resend(entryId, text),
    onRetry: (entryId, text) => void actionsRef.current.resend(entryId, text),
    onFork: messageId => void actionsRef.current.fork(messageId),
    onOpenSubagent: (id, label) => actionsRef.current.onOpenSubagent(id, label),
    onOpenFile: path => actionsRef.current.onOpenFile(path),
    onOpenArtifact: (id, title) => actionsRef.current.onOpenArtifact?.(id, title),
    onUiAction: text => void actionsRef.current.send(text),
    ...(canOpenChange ? { onOpenChange: (path: string) => actionsRef.current.onOpenChange?.(path) } : {}),
  }), [canOpenChange])
  const agentId = summary?.id ?? streamingFor.current ?? 'draft'
  const timelineAgent = useMemo<TimelineAgent>(() => ({ id: agentId, role: 'coordinator' }), [agentId])
  const waiting = approvals.length > 0
  // The side panel's Overview reads what this session did from here (lib/run-overview.ts).
  // While streaming with the side panel closed, skip re-walking the transcript on pure text deltas.
  const overviewKey = sessionId ? `${workspace}\n${sessionId}` : undefined
  const lastEntry = entries.at(-1)
  const lastBlock = lastEntry?.kind === 'agent' ? lastEntry.blocks.at(-1) : undefined
  const lastBlockState = lastBlock?.kind === 'tool'
    ? lastBlock.tool.status
    : lastBlock?.kind === 'subagent'
    ? lastBlock.agent.status
    : lastBlock?.kind === 'notice'
    ? lastBlock.tone
    : ''
  const liveOverviewStamp = !workbenchOpen && live && lastEntry?.kind === 'agent'
    ? `${overviewKey ?? ''}|${entries.length}:${lastEntry.blocks.length}:${lastBlock?.kind ?? ''}:${lastBlockState}`
    : undefined
  const overviewCache = useRef<{ stamp: string; plan: PlanPayload | undefined; value: ReturnType<typeof overviewOf> } | undefined>(undefined)
  const overview = useMemo(() => {
    if (!overviewKey) return undefined
    if (liveOverviewStamp !== undefined && overviewCache.current?.stamp === liveOverviewStamp && overviewCache.current.plan === plan) {
      return overviewCache.current.value
    }
    const next = overviewOf(overviewKey, entries, live, plan)
    overviewCache.current = liveOverviewStamp !== undefined
      ? { stamp: liveOverviewStamp, plan, value: next }
      : undefined
    return next
  }, [overviewKey, entries, live, plan, liveOverviewStamp])
  useEffect(() => { publishOverview(overview) }, [overview])
  const contextRatio = context && context.limit > 0 ? context.ratio : undefined
  const sky = useMemo<TimelineSky>(() => ({
    waiting,
    ...(contextRatio !== undefined ? { contextRatio } : {}),
  }), [waiting, contextRatio])

  const links = useMemo<LinkHandlers>(() => ({
    workspace,
    ...(onOpenPath ? { openPath: onOpenPath } : {}),
    ...(onBrowserActivity ? { openLocalUrl: (url: string) => { onBrowserActivity(); void navigateBrowser(url).catch(() => undefined) } } : {}),
  }), [workspace, onOpenPath, onBrowserActivity])
  const apiKeyMissing = config !== undefined && !config.apiKeySet && !(config.models.some(model => model.apiKeySet))
  const empty = !loading && entries.length === 0
  const title = summary?.title || (sessionId ? 'Untitled session' : 'New session')
  const workspacePath = parseWorkspace(workspace).path
  const folderLabel = workspaceLabel !== undefined ? workspaceLabel : (workspacePath ? folderName(workspacePath) : '')

  const disabledReason = useMemo(() => apiKeyMissing
    ? <>No model API key is configured. <button type="button" className="link-button inline" onClick={onOpenSettings}>Open settings</button></>
    : busy, [apiKeyMissing, busy, onOpenSettings])
  // The composer is memoized so a streamed frame or a scroll does not re-render it while you type.
  const onComposerSettings = useStableCallback((patch: Partial<RunSettings>) => void changeSettings(patch))
  const onComposerSubmit = useStableCallback(send)
  const onComposerSteer = useStableCallback(steer)
  const onComposerStop = useStableCallback(() => void stop())

  return (
    <main className={empty ? 'conversation is-welcome' : 'conversation'}>
      <header className="conv-header">
        {/* Always rendered: it folds away while the sidebar is open, so the title glides instead of jumping. */}
        <button type="button" className="text-button header-sidebar-toggle" onClick={onToggleSidebar} aria-label="Show sidebar" title={`Show sidebar (${MOD}B)`}
          aria-hidden={sidebarOpen || undefined} tabIndex={sidebarOpen ? -1 : undefined}>
          Sidebar
        </button>
        {/* The frame (app.md): the title, then the session's own menu right after it; the tools at the end. */}
        <div className="conv-title-wrap">
          <div className="conv-title-row" title={workspace}>
            {/* A new session's page has no title row, as in Claude's app; the heading stays for screen readers. */}
            {summary ? <EditableTitle value={title} onSave={rename} /> : <h1 className={`conv-title${empty ? ' visually-hidden' : ''}`}>{title}</h1>}
            {summary && (
              <Menu
                label="Session actions"
                align="start"
                className="header-more"
                trigger={<MoreHorizontal size={16} />}
                items={[
                  { key: 'fork', label: 'Fork entire session', onSelect: () => void fork(), disabled: live },
                  { key: 'copy-link', label: 'Copy session link', onSelect: () => copyToClipboard(sessionLink(workspace, summary.id)) },
                  { key: 'copy-id', label: 'Copy session ID', onSelect: () => copyToClipboard(summary.id) },
                  { key: 'compact', label: 'Compact context', onSelect: () => void compact(), disabled: live || entries.length === 0 },
                  ...(onTemporaryChat ? [{ key: 'temporary', label: 'Temporary chat', onSelect: onTemporaryChat }] : []),
                  'separator',
                  { key: 'delete', label: 'Delete session', danger: true, onSelect: () => void remove(), disabled: live },
                ]}
              />
            )}
          </div>
          {summary && (folderLabel || summary.parentSessionId) && (
            <div className="conv-subtitle">
              {folderLabel && <span className="conv-folder" title={workspacePath}>{folderLabel}</span>}
              {summary.parentSessionId && <span className="conv-tag">Forked</span>}
            </div>
          )}
        </div>
        {inTitleBar(titleSlot, <div className="conv-header-actions">
          {/* What the task is doing, as a small signal and a grey word; Stop beside it while it works (docs/design/app.md, "Frame"). */}
          {(live || waiting) && (
            <span className={`title-status signal-${waiting ? 'you' : 'working'}`} role="status">
              <Bead />
              {waiting ? 'Needs you' : 'Working'}
            </span>
          )}
          {streamingHere && (
            <button type="button" className="button secondary small title-stop" onClick={onComposerStop} aria-label="Stop the task">
              Stop
            </button>
          )}
          <div className="header-group header-tools">
          {!sessionId && !startingDraft && onTemporaryChat && (
            <button type="button" className="text-button header-word" onClick={onTemporaryChat} title="A chat beside this one that isn't saved">
              Temporary chat
            </button>
          )}
          {sessionId && <BackgroundJobs key={`${workspace}:${sessionId}`} workspace={workspace} sessionId={sessionId} onOpenBrowser={onBrowserActivity} />}
          {/* The side panel opens from one quiet icon; once open, its own tabs and ✕ take over (app.md, "Side panel"). */}
          {onToggleWorkbench && !workbenchOpen && (
            <button type="button" className="icon-button small header-panel" aria-label="Show side panel" title={`Show side panel (${MOD}J)`} onClick={onToggleWorkbench}>
              <PanelRight size={16} />
            </button>
          )}
          </div>
        </div>)}
      </header>

      {/* The work surface (docs/design/app.md, "Frame"): white and rounded on the warm frame, under the title bar. */}
      <div className="work-surface">
      <Snowfall />
      <SelectionAsk scope={scroller} />
      <div className="conv-scroll" ref={scroller} onScroll={onScrollWithPaging}>
        <div className="conv-column">
          {/* Install hints are about the machine the host runs on: on a server that is not the person's. */}
          {!onServer && <ComputerHint enabled={config?.config.computerUse === true} />}

          {!onServer && <MxcHint />}
          {loading && entries.length === 0 && <TimelineSkeleton />}
          {busy === 'Compacting context…' && <div className="notice notice-info" role="status">Compacting context…</div>}
          {empty && <WelcomeHero agentType={settings.agentType} />}
          {loadingOlder && (
            <div className="load-older" role="status">Loading older messages…</div>
          )}
          <LinkContext.Provider value={links}>
          <Timeline
            entries={entries}
            running={live}
            actions={timelineActions}
            agent={timelineAgent}
            processView={processView}
            onProcessViewChange={setProcessView}
            sky={sky}
          />
          </LinkContext.Provider>
          {overview?.pullRequest && onOpenPullRequest && (
            <PullRequestCard workspace={workspace} url={overview.pullRequest} onOpen={onOpenPullRequest} />
          )}
          {remoteRunning && !streamingHere && (
            <div className="notice notice-info remote-run">
              <span>This session is running elsewhere<span className="status-dots" aria-hidden /> Updates appear automatically.</span>
            </div>
          )}
        </div>
      </div>

      <div className="conv-dock">
        <div className="conv-column">
          {showJump && (
            <button type="button" className="jump-button" onClick={jump} aria-label="Jump to latest">
              Latest
            </button>
          )}
          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button type="button" className="icon-button tiny" aria-label="Dismiss" onClick={() => setError(undefined)}><X size={14} /></button>
            </div>
          )}
          {commandNotice && <div className="notice notice-info" role="status">{commandNotice}</div>}
          {sessionId && recovery && !recovery.safe && !live && (
            <div className="notice notice-warn recovery-notice" role="status">
              <span>
                The last run stopped when the app closed.
                {recovery.uncertainCalls.length > 0 && ` ${recovery.uncertainCalls.join(', ')} may already have taken effect, so the agent will check before repeating it.`}
              </span>
              <button type="button" className="button small secondary" onClick={() => void resumeInterrupted(sessionId)}>Resume</button>
            </div>
          )}
          {sessionId && <QuestionPanel key={`${workspace}:${sessionId}`} workspace={workspace} sessionId={sessionId} running={live} onResumeQueued={() => { pendingResume.current = sessionId; setResumeVersion(version => version + 1) }} />}
          {/* With the side panel open, the plan lives in its Overview. */}
          {!workbenchOpen && plan && (plan.items.length > 0 || plan.status === 'pending') && <PlanPanel plan={plan} running={live} />}
          {sessionId && (
            <QueuedMessages
              items={queues[sessionId] ?? []}
              live={live}
              onSend={item => void sendQueued(item)}
              onEdit={item => {
                setQueue(sessionId, items => items.filter(each => each.id !== item.id))
                insertIntoComposer({ text: item.text, images: item.images })
              }}
              onRemove={item => setQueue(sessionId, items => items.filter(each => each.id !== item.id))}
            />
          )}
          {/* A call waiting on the person is part of the composer: a tinted band on top of the same shell (app.md, "Chat"). */}
          <div className={`composer-stack${approvals.length ? ' has-approval' : ''}`}>
          {approvals.map((approval, index) => (
            <ApprovalCard key={approval.id} approval={approval} autoFocus={index === 0} onAnswer={(allow, once) => void answer(approval, allow, once)} />
          ))}
          <Composer
            settings={settings}
            onSettingsChange={onComposerSettings}
            models={config?.models ?? NO_MODELS}
            defaultModelId={config?.effective.modelId}
            config={config}
            onConfigChanged={onConfigSaved}
            canManageModels={!onServer}
            commands={allCommands}
            completeArgument={completeArgument}
            searchFiles={searchFiles}
            attachFile={attachFile}
            running={live}
            allowWhileRunning
            locked={live || Boolean(busy)}
            modelLocked={Boolean(busy)}
            onOpenSettings={onOpenSettings}
            disabledReason={disabledReason}
            onSubmit={onComposerSubmit}
            onSteerSubmit={onComposerSteer}
            onStop={onComposerStop}
            placeholder={live ? `Queue a message for after this run… (${MOD}Enter steers now)` : sessionId ? 'Reply… (/ for commands, @ for files)' : PLACEHOLDERS[settings.agentType]}
            autoFocusKey={sessionId ?? 'draft'}
            resetKey={`${workspace}:${sessionId ?? 'draft'}`}
            workspace={workspace}
            sessionId={sessionId ?? undefined}
          />
          </div>
          {empty && !sessionId && home}
        </div>
      </div>
      </div>
    </main>
  )
})

const NO_MODELS: ConfigSnapshot['models'] = []

/** The newest page of the sessions viewed last, so switching back to one shows it at once. */
const recentDetails = new Map<string, SessionDetail>()
const RECENT_DETAILS = 6

function detailKey(workspace: string, id: string): string {
  return `${workspace}\n${id}`
}

function rememberDetail(key: string, detail: SessionDetail): void {
  recentDetails.delete(key)
  recentDetails.set(key, detail)
  while (recentDetails.size > RECENT_DETAILS) {
    const oldest = recentDetails.keys().next().value
    if (oldest === undefined) break
    recentDetails.delete(oldest)
  }
}

/** The first transcript row in view, and how far below the top of the viewport it sits. */
function readingAnchor(scroller: HTMLElement): { node: Element; offset: number } | undefined {
  const top = scroller.getBoundingClientRect().top
  for (const node of scroller.querySelectorAll('.timeline > *')) {
    const rect = node.getBoundingClientRect()
    if (rect.bottom > top) return { node, offset: rect.top - top }
  }
  return undefined
}

function countMessages(events: readonly SessionEvent[]): number {
  return events.filter(event => event.type === 'user/message' || event.type === 'assistant/message').length
}

function latestPlan(events: readonly SessionEvent[]): PlanPayload | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'plan') return event.payload
  }
  return undefined
}

// ---------------------------------------------------------------------------

function EditableTitle({ value, onSave }: { value: string; onSave: (value: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(value)
  if (!editing) {
    return (
      <button type="button" className="conv-title editable" onClick={() => { setDraft(value); setEditing(true) }} title="Rename">
        <span>{value}</span>
      </button>
    )
  }
  const commit = () => {
    setEditing(false)
    if (draft.trim() && draft.trim() !== value) onSave(draft)
  }
  return (
    <input
      className="conv-title-input"
      value={draft}
      autoFocus
      aria-label="Session title"
      onChange={event => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={event => {
        if (event.key === 'Enter') commit()
        if (event.key === 'Escape') setEditing(false)
      }}
    />
  )
}




/**
 * A call that waits on the person, in the chat right above the composer
 * (docs/design/app.md, "Chat"): the question with a rust dot, what it runs in
 * mono, then numbered answers. 1, 2 and 3 (or arrows and Enter) pick one;
 * Escape says no. "No" hands the composer back to say what to do instead.
 */
export function ApprovalCard({ approval, onAnswer, autoFocus = true }: { approval: Approval; onAnswer: (allow: boolean, once?: boolean) => void; autoFocus?: boolean }) {
  const outside = escalation(approval.input)
  const where = approvalWhere(approval.input)
  const question = approval.tool === 'shell' ? 'Run this command?'
    : approval.grant ? `Let tnega ${approval.grant.label}?`
    : `Use ${toolName(approval.tool).toLowerCase()}${approval.via === 'run_code' ? ' from a CodeMode script' : ''}?`
  const why = approval.reason ? 'Flagged a risk' : outside ? 'Outside the sandbox' : NETWORK_TOOLS.has(approval.tool) ? 'Needs network' : where
  const answers: Array<{ label: string; pick: () => void }> = [
    { label: 'Yes', pick: () => onAnswer(true, Boolean(approval.grant)) },
    ...(approval.grant ? [{ label: `Yes, and ${approval.grant.label} from now on`, pick: () => onAnswer(true) }] : []),
    { label: 'No, tell tnega what to do instead', pick: () => { onAnswer(false); insertIntoComposer({}) } },
  ]
  const [active, setActive] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const focusOnMount = useRef(autoFocus)
  useEffect(() => {
    // Take the keys only from the chat itself, and never while the person is typing there: focus in
    // the terminal, an editor or another panel stays put, so a stray Enter or 1 approves nothing.
    if (!focusOnMount.current) return
    const focused = document.activeElement
    const inChat = !focused || focused === document.body || Boolean(focused.closest('.conv-column'))
    const typing = focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement ? focused.value.trim() !== ''
      : focused instanceof HTMLElement && focused.isContentEditable
    if (inChat && !typing) list.current?.querySelector<HTMLButtonElement>('button')?.focus()
  }, [])
  const move = (index: number) => {
    const next = (index + answers.length) % answers.length
    setActive(next)
    list.current?.querySelectorAll<HTMLButtonElement>('button')[next]?.focus()
  }
  return (
    <div
      className="approval-card"
      role="alertdialog"
      aria-label="Permission request"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onAnswer(false)
          insertIntoComposer({})
          return
        }
        if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return
        const digit = Number(event.key)
        if (Number.isInteger(digit) && digit >= 1 && digit <= answers.length) {
          event.preventDefault()
          answers[digit - 1]!.pick()
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          move(active + (event.key === 'ArrowDown' ? 1 : -1))
        }
      }}
    >
      <div className="approval-head">
        <span className="signal signal-you" aria-hidden><Bead /></span>
        <span className="approval-question">{question}</span>
        {why && <span className="approval-why">{why}</span>}
      </div>
      {approval.input && <pre className="approval-input">{approvalText(approval.input)}</pre>}
      {(approval.reason || outside?.justification || approval.via === 'run_code') && (
        <p className="approval-note">
          {approval.reason
            ? <>The agent flagged a risk: {approval.reason}</>
            : outside?.justification
            ? <>It runs outside the sandbox, with your full access: {outside.justification}</>
            : <>A CodeMode script made this call.</>}
        </p>
      )}
      <div className="approval-answers" ref={list} role="group" aria-label="Answers">
        {answers.map((answer, index) => (
          <button
            key={answer.label}
            type="button"
            className={`approval-answer${index === active ? ' is-active' : ''}`}
            aria-label={answer.label}
            aria-keyshortcuts={String(index + 1)}
            onFocus={() => setActive(index)}
            onClick={answer.pick}
          >
            <span className="approval-key" aria-hidden>{index + 1}</span>
            <span>{answer.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/** Tools whose calls reach the network: the card says so in its head row. */
const NETWORK_TOOLS = new Set(['http_get', 'web_fetch', 'web_search', 'request_network_access'])

/** "Shell", "Computer click": the tool in words for the card's head row. */
function toolName(tool: string): string {
  const words = tool.replace(/[_-]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : tool
}

/** Where the call acts: its working folder, file or site, when the input names one. */
function approvalWhere(input: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(input)
    if (!parsed || typeof parsed !== 'object') return undefined
    const cwd: unknown = Reflect.get(parsed, 'cwd')
    if (typeof cwd === 'string' && cwd.trim()) return `in ${cwd.trim()}`
    const path: unknown = Reflect.get(parsed, 'path')
    if (typeof path === 'string' && path.trim()) return path.trim()
    const url: unknown = Reflect.get(parsed, 'url')
    if (typeof url === 'string' && url.trim()) {
      try { return new URL(url).host || url } catch { return url }
    }
  } catch {
    // Plain text input names no place.
  }
  return undefined
}

/** Whether a request asks to run outside the sandbox, and why. */
function escalation(input: string): { justification?: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(input)
    if (!parsed || typeof parsed !== 'object' || Reflect.get(parsed, 'escalate') !== true) return undefined
    const justification: unknown = Reflect.get(parsed, 'justification')
    return typeof justification === 'string' && justification.trim() ? { justification: justification.trim() } : {}
  } catch {
    return undefined
  }
}

/** Keep the command readable without hiding parameters that affect execution. */
function approvalText(input: string): string {
  try {
    const parsed: unknown = JSON.parse(input)
    if (parsed && typeof parsed === 'object') {
      const command: unknown = Reflect.get(parsed, 'command')
      if (typeof command === 'string') {
        const parameters = Object.fromEntries(Object.entries(parsed).filter(([key]) => key !== 'command'))
        return `$ ${command}${Object.keys(parameters).length ? `\n\n${JSON.stringify(parameters, null, 2)}` : ''}`
      }
      return JSON.stringify(parsed, null, 2)
    }
  } catch {
    // Plain text input.
  }
  return input
}

/** The plan as a white card: its title and count, one thin bar, then each numbered step. */
function PlanPanel({ plan, running }: { plan: PlanPayload; running: boolean }) {
  const [open, setOpen] = useState(true)
  const total = plan.items.length
  const done = plan.items.filter(item => item.status === 'done').length
  // The step in hand: the first one not yet done, while the agent works.
  const current = running ? plan.items.find(item => item.status === 'pending')?.id : undefined
  return (
    <section className={`plan-panel${open ? ' open' : ''}`} aria-label="Plan">
      <button type="button" className="plan-head" onClick={() => setOpen(v => !v)} aria-expanded={open} aria-label={`Plan, ${total ? `${done} of ${total}` : 'drafting'}`}>
        <span className="plan-title">Plan</span>
        <span className="plan-count">{total ? `${done} of ${total}` : 'Drafting…'}</span>
        <ChevronDown size={14} className="chevron" aria-hidden />
      </button>
      {plan.summary && open && <p className="plan-summary">{plan.summary}</p>}
      {total > 0 && (
        <div className="plan-progress" role="progressbar" aria-label="Plan progress" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
          <span className="plan-progress-fill" style={{ width: `${(done / total) * 100}%` }} />
        </div>
      )}
      {open && total > 0 && (
        <ol className="plan-items">
          {plan.items.map((item, index) => <PlanRow key={item.id} item={item} index={index} current={item.id === current} />)}
        </ol>
      )}
    </section>
  )
}

const PLACEHOLDERS: Record<AgentType, string> = {
  coding: 'Describe a change, a bug, or a question about the code…',
  work: 'Describe the spreadsheet, document or deck you need…',
  general: 'Ask anything…',
}

/** A plan step (app.md): its number, or a check once done; "Working" or "Failed" as a word at the end. */
function PlanRow({ item, index, current }: { item: PlanItem; index: number; current: boolean }) {
  const done = item.status === 'done'
  return (
    <li className={`plan-item status-${current ? 'running' : item.status}`}>
      <span className="plan-check" role="img" aria-label={done ? 'Done' : `Step ${index + 1}`}>
        {done ? <Check size={14} strokeWidth={2} aria-hidden /> : <span aria-hidden>{index + 1}</span>}
      </span>
      <span className="plan-item-text">
        {item.title}
        {item.detail && <span className="plan-detail">{item.detail}</span>}
      </span>
      {(item.status === 'failed' || current) && <Signal signal={item.status === 'failed' ? 'you' : 'working'} />}
    </li>
  )
}

function TimelineSkeleton() {
  return (
    <div className="skeleton" aria-label="Loading">
      <div className="skeleton-line right w40" />
      <div className="skeleton-line w90" />
      <div className="skeleton-line w75" />
      <div className="skeleton-line w60" />
    </div>
  )
}

