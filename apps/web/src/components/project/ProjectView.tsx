import { MoreHorizontal, PanelRight, X } from 'lucide-react'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { errorText } from '../../lib/hooks'
import { inTitleBar } from '../../lib/desktop-chrome'
import { followProject, isUnsupported, localReplies, projectApi } from '../../lib/project-api'
import { notifyDesktopWaiting } from '../../lib/desktop-completion'
import {
  activeCount,
  agentLabel,
  artifactsFor,
  awayDigest,
  board,
  fromSnapshot,
  LIGHT_LABEL,
  mainTimeline,
  plainPreview,
  reduceProject,
  threadLight,
  type AwayDigest,
  type MainItem,
  type ProjectState,
  type ReplyRef,
} from '../../lib/project-model'
import type { ArtifactFact, BoxEnvelope, ProjectStreamEvent, ThreadRecord } from '../../lib/project-types'
import type { ConfigSnapshot } from '../../lib/types'
import { LinkContext, type LinkHandlers } from '../../lib/links'
import { navigateBrowser } from '../../lib/browser-live'
import { fileOpenKind } from '../../lib/file-open'
import { FileActionsContext } from '../FileMenu'
import { BOARD_KEY, SKY_KEY, closeDoc, openDoc, openSideChat, openTool, select, toggle, type WorkbenchState } from '../../lib/workbench'
import type { WorkbenchProject } from '../workbench/Workbench'
import { PromptBox } from '../Composer'
import { ApprovalCard } from '../Conversation'
import { DecisionCard } from './DecisionCard'
import { BackgroundJobs } from '../BackgroundJobs'
import { Markdown } from '../Markdown'
import { Menu, SHEET_QUERY } from '../Menu'
import { useMediaQuery } from '../../lib/panels'
import { ArtifactCards, ArtifactContext, ArtifactDialog } from './Artifacts'
import { BoardPanel } from './Board'
import { SkyPanel } from './Sky'
import { LibraryPanel, SettingsPanel } from './ProjectPanels'
import { RoutinesPanel } from './Routines'
import { ExchangePanel } from './ExchangePanel'
import { ThreadPanel } from './ThreadPanel'
import { ThreadCard } from './ThreadCard'
import { GitCard } from './GitCard'
import { ChatRun as Run } from './ChatRun'
import { Reactions } from './Reactions'
import { Bead, Signal } from '../Signal'

/**
 * The last state of recently opened projects. Coming back to one shows it at
 * once while the fresh snapshot loads, instead of a blank skeleton each time
 * a project is clicked in the sidebar.
 */
const recent = new Map<string, ProjectState>()
const RECENT_LIMIT = 8
const recentKey = (workspace: string, projectId: string) => `${workspace}\0${projectId}`

function remember(key: string, state: ProjectState): void {
  recent.delete(key)
  recent.set(key, state)
  for (const oldest of recent.keys()) {
    if (recent.size <= RECENT_LIMIT) break
    recent.delete(oldest)
  }
}

/**
 * A project screen: the room on the left, and the project's own tabs (Board,
 * Library, Routines, opened threads, settings) in the same Workbench a
 * session uses. The tabs render here and are portalled into the Workbench's
 * project slot, so they share this view's state and live stream.
 */
export function ProjectView({
  workspace,
  projectId,
  threadId,
  config,
  onConfigChanged,
  onOpenThread,
  onDeleted,
  onChanged,
  sidebarOpen,
  onToggleSidebar,
  workbench,
  onWorkbench,
  panelSlot,
  onPanelTabs,
  onOpenSkies,
  titleSlot,
}: {
  workspace: string
  projectId: string
  threadId: string | undefined
  config: ConfigSnapshot | undefined
  onConfigChanged?: ((config: ConfigSnapshot) => void) | undefined
  onOpenThread: (threadId: string | undefined) => void
  onDeleted: () => void
  onChanged: () => void
  sidebarOpen: boolean
  onToggleSidebar: () => void
  workbench: WorkbenchState
  onWorkbench: (update: (state: WorkbenchState) => WorkbenchState) => void
  panelSlot: HTMLDivElement | null
  onPanelTabs: (tabs: WorkbenchProject['tabs']) => void
  /** Show every project's sky at once (the Sky tab's "All skies"). */
  onOpenSkies?: (() => void) | undefined
  /** The desktop title-bar row over the open Workbench: the header actions move there. */
  titleSlot?: HTMLElement | null | undefined
}) {
  const [state, setState] = useState<ProjectState | undefined>(() => recent.get(recentKey(workspace, projectId)))
  useEffect(() => {
    if (state && state.project.id === projectId) remember(recentKey(workspace, projectId), state)
  }, [state, workspace, projectId])
  const [error, setError] = useState<string | undefined>()
  const [connected, setConnected] = useState(true)
  const [notice, setNotice] = useState<string | undefined>()
  const [replyTarget, setReplyTarget] = useState<ReplyRef | undefined>()
  const [openedArtifact, setOpenedArtifact] = useState<ArtifactFact>()
  const artifactTrigger = useRef<HTMLElement | null>(null)
  const openArtifact = useCallback((artifact: ArtifactFact) => {
    if (!artifactTrigger.current || !openedArtifact) {
      artifactTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }
    setOpenedArtifact(artifact)
  }, [openedArtifact])
  const closeArtifact = useCallback(() => {
    setOpenedArtifact(undefined)
    // Restore the original card after the dialog and its composer clean up focus.
    queueMicrotask(() => artifactTrigger.current?.focus())
  }, [])
  const [sourceMessage, setSourceMessage] = useState<string>()
  const [seen, markSeen] = useSeenThreads(projectId)
  const files = useContext(FileActionsContext)
  const links = useMemo<LinkHandlers>(() => ({
    workspace,
    // The app's file click (HTML in the browser, Markdown rendered); without it, Files or a preview.
    openPath: files.open ?? (path => onWorkbench(current => fileOpenKind(path) === 'preview'
      ? openDoc(current, { kind: 'preview', path }) : openTool(current, 'files', path))),
    openLocalUrl: url => {
      onWorkbench(current => openTool(current, 'browser'))
      void navigateBrowser(url).catch(reason => setError(errorText(reason)))
    },
    thread: id => {
      const thread = state?.threads[id]
      if (!thread) return undefined
      const tone = threadLight(state, thread, seen)
      return { label: thread.label, tone, status: LIGHT_LABEL[tone], open: () => openThreadRef.current(id) }
    },
  }), [workspace, files.open, onWorkbench, state, seen])

  // Snapshot first, then follow the change stream from its cursor.
  useEffect(() => {
    setOpenedArtifact(undefined)
    setState(recent.get(recentKey(workspace, projectId)))
    setError(undefined)
    let stop: (() => void) | undefined
    let cancelled = false
    const queue: ProjectStreamEvent[] = []
    let frame: number | undefined
    const flush = () => {
      frame = undefined
      const events = queue.splice(0)
      if (events.length) setState(current => current && events.reduce(reduceProject, current))
    }
    projectApi.snapshot(workspace, projectId).then(snapshot => {
      if (cancelled) return
      setState(fromSnapshot(snapshot, localReplies(projectId)))
      stop = followProject(workspace, projectId, snapshot.cursor, event => {
        queue.push(event)
        frame ??= requestAnimationFrame(flush)
      }, setConnected)
    }, reason => !cancelled && setError(errorText(reason)))
    return () => {
      cancelled = true
      stop?.()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [workspace, projectId])

  // Keep the sidebar list fresh when the project's name or archive state changes.
  const name = state?.project.name
  const archived = state?.project.archived
  useEffect(() => {
    if (name !== undefined) onChanged()
  }, [name, archived, onChanged])

  /**
   * Open a thread in the side panel, beside the project chat (docs/design/app.md, "Project").
   * Expand moves it to the chat column, where the address remembers it; a phone has no
   * panel beside the chat, so it opens there directly.
   */
  const narrow = useMediaQuery(SHEET_QUERY)
  const labelOf = useRef((id: string) => id)
  labelOf.current = id => state?.threads[id]?.label ?? 'Thread'
  const openThread = useCallback((id: string) => {
    if (narrow) {
      onOpenThread(id)
      return
    }
    onWorkbench(current => openDoc(current, { kind: 'thread', id, label: labelOf.current(id) }))
  }, [narrow, onOpenThread, onWorkbench])
  const closeThread = useCallback(() => onOpenThread(undefined), [onOpenThread])
  const expandThread = useCallback((id: string) => {
    onWorkbench(current => closeDoc(current, `thread:${id}`, BOARD_KEY))
    onOpenThread(id)
  }, [onOpenThread, onWorkbench])
  const collapseThread = useCallback((id: string) => {
    onOpenThread(undefined)
    onWorkbench(current => openDoc(current, { kind: 'thread', id, label: labelOf.current(id) }))
  }, [onOpenThread, onWorkbench])
  // Links in messages open threads through the latest `openThread`.
  const openThreadRef = useRef(openThread)
  openThreadRef.current = openThread

  const openExchange = (firstId: string, secondId: string) => {
    if (!state) return
    onWorkbench(current => openDoc(current, { kind: 'exchange', firstId, secondId,
      label: `${agentLabel(state, firstId)} ↔ ${agentLabel(state, secondId)}` }))
  }

  const openSource = (message: BoxEnvelope) => {
    const recipient = message.recipients.find(address => address.kind === 'agent')
    if (message.sender.kind === 'agent' && recipient) {
      openExchange(message.sender.id, recipient.id)
    } else if (message.placement.kind === 'thread') {
      openThread(message.placement.threadId)
    }
    setSourceMessage(message.messageId)
  }
  useEffect(() => {
    if (!sourceMessage) return
    const target = document.getElementById(`msg-${sourceMessage}`)
    if (!target) return
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    target.classList.add('flash')
    setSourceMessage(undefined)
  }, [sourceMessage, workbench.active, panelSlot, state])

  // The thread in the chat column (or, from an older layout, in a side-panel tab) counts as read.
  const docThreadId = workbench.open && workbench.active.startsWith('thread:') ? workbench.active.slice('thread:'.length) : undefined
  const shownThreadId = threadId && state?.threads[threadId] ? threadId : docThreadId
  const shownThread = shownThreadId && state ? state.threads[shownThreadId] : undefined
  useEffect(() => {
    if (shownThread) markSeen(shownThread.id, shownThread.updatedAt)
  }, [shownThread, markSeen])

  // Results do not chime: they stay in their threads and come back as one digest after an
  // absence. Only a decision card or a permission request asks for the user on its own.
  const awayFrom = useAwaySince(projectId)
  const [digestClosed, setDigestClosed] = useState<number | undefined>(undefined)
  const digest = useMemo(() => (state && awayFrom !== undefined && digestClosed !== awayFrom
    ? awayDigest(state, seen, awayFrom) : undefined), [state, seen, awayFrom, digestClosed])
  const closeDigest = () => {
    for (const thread of [...(digest?.done ?? []), ...(digest?.failed ?? [])]) markSeen(thread.id, thread.updatedAt)
    setDigestClosed(awayFrom)
  }

  const loadedRef = useRef(false)
  // The Board tab carries a count: what needs you, else what is working.
  const columns = useMemo(() => (state ? board(state, seen) : []), [state, seen])
  const needs = columns.find(column => column.key === 'needs')?.threads.length ?? 0
  const live = columns.find(column => column.key === 'working')?.threads.length ?? 0
  // What asks for the user: open decision cards and permission requests.
  const asks = (state?.decisions.length ?? 0) + (state?.approvals.length ?? 0)
  // The sidebar's status for this project follows its threads and its open decisions.
  useEffect(() => {
    if (loadedRef.current) onChanged()
    loadedRef.current = true
  }, [needs, live, asks, onChanged])
  const routineCount = state?.routines.filter(routine => routine.data.enabled).length ?? 0
  useEffect(() => {
    onPanelTabs([
      { tab: 'sky', attention: needs > 0 || asks > 0 },
      { tab: 'board', badge: needs || live, attention: needs > 0 || asks > 0 },
      { tab: 'library' },
      { tab: 'routines', badge: routineCount },
    ])
  }, [needs, live, asks, routineCount, onPanelTabs])

  const items = useMemo(() => (state ? mainTimeline(state) : []), [state])
  const coordinatorRunning = state ? Boolean(state.running[state.coordinatorId]) : false
  const messageTargetId = replyTarget?.who === 'thread' && replyTarget.threadId
    ? replyTarget.threadId : state?.coordinatorId
  const messageTargetRunning = Boolean(messageTargetId && state?.running[messageTargetId])

  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useEffect(() => {
    const el = scroller.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [items, state?.approvals])

  const send = useCallback(async (text: string, interrupt = false) => {
    // Replying to a thread card is a direct message to that thread.
    if (replyTarget?.who === 'thread' && replyTarget.threadId) {
      try {
        await projectApi.sendToThread(workspace, projectId, replyTarget.threadId, text, interrupt)
        setReplyTarget(undefined)
        openThread(replyTarget.threadId)
        return true
      } catch (reason) {
        setError(errorText(reason))
        return false
      }
    }
    const replyTo = replyTarget?.id
    try {
      const receipt = await projectApi.send(workspace, projectId, text, replyTo, interrupt)
      // Show the message immediately; the stream will confirm the same envelope.
      setState(current => current && reduceProject(current, {
        type: 'message',
        seq: current.cursor,
        envelope: {
          messageId: receipt.messageId,
          projectId,
          sender: { kind: 'user', id: 'user' },
          recipients: [{ kind: 'agent', id: current.coordinatorId }],
          placement: { kind: 'main' },
          kind: 'user-message',
          text,
          refs: [],
          ...(replyTo ? { causationId: replyTo } : {}),
          ...(interrupt ? { interrupt: true } : {}),
          createdAt: receipt.createdAt,
        },
      }))
      pinned.current = true
      setReplyTarget(undefined)
      return true
    } catch (reason) {
      setError(errorText(reason))
      return false
    }
  }, [workspace, projectId, replyTarget, openThread])

  const stopMessageTarget = async () => {
    if (!messageTargetId) return
    try {
      await projectApi.stopThread(workspace, projectId, messageTargetId)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  /** Scroll to a message in the conversation, or open the thread it came from. */
  const jump = useCallback((ref: ReplyRef) => {
    const target = ref.inMain ? document.getElementById(`msg-${ref.id}`) : null
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      target.classList.remove('flash')
      void target.offsetWidth
      target.classList.add('flash')
    } else if (ref.threadId) {
      openThread(ref.threadId)
    }
  }, [openThread])

  // A decision card asks for the user once: badge and chime when it first appears.
  useEffect(() => {
    for (const decision of state?.decisions ?? []) notifyDesktopWaiting(`decision:${decision.id}`)
  }, [state?.decisions])

  const answerDecision = async (decisionId: string, choice: number) => {
    try {
      await projectApi.answerDecision(workspace, projectId, decisionId, choice)
      setState(current => current && { ...current, decisions: current.decisions.filter(item => item.id !== decisionId) })
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const answer = async (approvalId: string, allow: boolean, once = false) => {
    setState(current => current && { ...current, approvals: current.approvals.filter(a => a.id !== approvalId) })
    try {
      await projectApi.approve(workspace, projectId, approvalId, allow, once)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const pause = async () => {
    try {
      if (state?.project.paused) {
        await projectApi.resume(workspace, projectId)
        setState(current => current && { ...current, project: { ...current.project, paused: false } })
        setNotice('Project resumed.')
      } else {
        await projectApi.pause(workspace, projectId)
        setState(current => current && { ...current, project: { ...current.project, paused: true } })
        setNotice('Project paused. Queued messages and routines wait until you resume.')
      }
    } catch (reason) {
      setNotice(isUnsupported(reason) ? 'Pausing a project is not supported by this server yet.' : errorText(reason))
    }
  }

  if (error && !state) {
    return (
      <main className="conversation">
        <div className="welcome"><p>{error}</p></div>
      </main>
    )
  }

  if (!state) {
    return (
      <main className="conversation">
        <div className="conv-column"><div className="skeleton"><div className="skeleton-line right w40" /><div className="skeleton-line w90" /><div className="skeleton-line w60" /></div></div>
      </main>
    )
  }

  const working = activeCount(state)
  const active = workbench.active
  const activeDoc = workbench.docs.find(doc => doc.key === active)
  const panel = !panelSlot ? null : active === SKY_KEY
    ? <SkyPanel state={state} visible={workbench.open} onOpenThread={openThread} onAnswer={(id, choice) => void answerDecision(id, choice)} onOpenArtifact={openArtifact} onOpenFull={onOpenSkies} />
    : active === BOARD_KEY
    ? <BoardPanel workspace={workspace} state={state} seen={seen} onOpenThread={openThread} />
    : active === 'project:library'
      ? <LibraryPanel workspace={workspace} state={state} onOpenSource={openSource} />
      : active === 'project:routines'
        ? <RoutinesPanel workspace={workspace} state={state} onOpenThread={openThread} />
        : active === 'project-settings'
          ? <SettingsPanel key={state.project.id} workspace={workspace} state={state} config={config} onConfigChanged={onConfigChanged} onDeleted={onDeleted} />
          : activeDoc?.kind === 'exchange'
            ? <ExchangePanel workspace={workspace} state={state} firstId={activeDoc.firstId} secondId={activeDoc.secondId}
                onOpenThread={openThread} onClose={() => onWorkbench(current => closeDoc(current, active, BOARD_KEY))} />
          : docThreadId
            ? <ThreadPanel key={docThreadId} workspace={workspace} state={state} threadId={docThreadId} onBack={() => onWorkbench(current => select(current, BOARD_KEY))} onExpand={() => expandThread(docThreadId)} onOpenExchange={openExchange} />
            : null

  return (
      <LinkContext.Provider value={links}>
      <ArtifactContext.Provider value={openArtifact}>
      {openedArtifact && <ArtifactDialog key={`${projectId}:${openedArtifact.id}`} workspace={workspace} state={state} artifact={openedArtifact} onClose={closeArtifact}
        onThread={thread => setState(current => current && ({ ...current, threads: { ...current.threads, [thread.id]: thread } }))} />}
      <main className="conversation project-main">
        <header className="conv-header">
          {/* Always rendered: it folds away while the sidebar is open, so the title glides instead of jumping. */}
          <button type="button" className="text-button header-sidebar-toggle" onClick={onToggleSidebar} aria-label="Show sidebar" title={`Show sidebar (${MOD}B)`}
            aria-hidden={sidebarOpen || undefined} tabIndex={sidebarOpen ? -1 : undefined}>
            Sidebar
          </button>
          <div className="conv-title-wrap">
            <div className="conv-title-row">
              <h1 className="conv-title">
                {threadId && state.threads[threadId]
                  ? <><button type="button" className="conv-crumb" onClick={closeThread}>{state.project.name}</button><span className="conv-crumb-sep" aria-hidden>/</span><span>{state.threads[threadId].label}</span></>
                  : <span>{state.project.name}</span>}
              </h1>
              {/* The project's own menu sits right after its name (app.md, "The frame"). */}
              <Menu
                label="Project actions"
                align="start"
                className="header-more"
                trigger={<MoreHorizontal size={16} />}
                items={[
                  { key: 'settings', label: 'Project settings', onSelect: () => onWorkbench(current => openDoc(current, { kind: 'settings', label: 'Settings' })) },
                  { key: 'pause', label: state.project.paused ? 'Resume project' : 'Pause all work', onSelect: () => void pause() },
                  { key: 'temporary', label: 'Temporary chat', onSelect: () => onWorkbench(current => openSideChat(current)) },
                ]}
              />
            </div>
            {state.project.archived && (
              <div className="conv-subtitle"><span className="conv-tag">Archived</span></div>
            )}
          </div>
          {inTitleBar(titleSlot, <div className="conv-header-actions">
            {/* What the project is doing, as a small dot and a grey word (docs/design/app.md, "Frame"). */}
            {!connected
              ? <span className="title-status" role="status">Reconnecting…</span>
              : working > 0 && (
                <span className="title-status signal-working" role="status">
                  <Bead />
                  {working === 1 ? 'Working' : `${working} working`}
                </span>
              )}
            <BackgroundJobs workspace={workspace} onOpenBrowser={() => onWorkbench(current => openTool(current, 'browser'))} />
            {narrow ? (
              // A phone opens on the room; the Board is one word away, with what needs you.
              <button
                type="button"
                className="text-button header-word board-word"
                onClick={() => onWorkbench(current => select(current, BOARD_KEY))}
                aria-label={needs ? `Open threads, ${needs} need${needs === 1 ? 's' : ''} you` : live ? `Open threads, ${live} working` : 'Open threads'}
              >
                {needs || live ? `Threads · ${needs || live}` : 'Threads'}
              </button>
            ) : !workbench.open && (
              <button type="button" className="icon-button small header-panel" onClick={() => onWorkbench(toggle)}
                aria-label="Show side panel" title={`Show side panel (${MOD}J)`}>
                <PanelRight size={16} />
              </button>
            )}
          </div>)}
        </header>

        {/* The work surface (docs/design/app.md, "Frame"): white and rounded on the warm frame, under the title bar. */}
        <div className="work-surface">
        {threadId && state.threads[threadId] ? (
          <ThreadPanel
            key={threadId}
            layout="column"
            workspace={workspace}
            state={state}
            threadId={threadId}
            onBack={closeThread}
            {...(!narrow ? { onCollapse: () => collapseThread(threadId) } : {})}
            onOpenExchange={openExchange}
            composerContext={error ? <div className="notice notice-error" role="alert"><span>{error}</span></div> : undefined}
            hasComposerCards={
              state.decisions.some(decision => decision.threadId === threadId || !decision.threadId)
              || state.approvals.length > 0
            }
            composerCards={
              <>
                {state.decisions
                  .filter(decision => decision.threadId === threadId || !decision.threadId)
                  .map(decision => (
                    <DecisionCard
                      key={decision.id}
                      decision={decision}
                      threadLabel={decision.threadId ? state.threads[decision.threadId]?.label : undefined}
                      onAnswer={choice => answerDecision(decision.id, choice)}
                      onOpenThread={openThread}
                    />
                  ))}
                {state.approvals.map(approval => (
                  <ApprovalCard key={approval.id} approval={approval} onAnswer={(allow, once) => void answer(approval.id, allow, once)} />
                ))}
              </>
            }
          />
        ) : <>
        <div className="conv-scroll" ref={scroller} onScroll={() => {
          const el = scroller.current
          if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}>
          <div className="conv-column">
            {items.length === 0 && <ProjectEmpty name={state.project.name} />}
            <Room
              workspace={workspace}
              items={items}
              state={state}
              coordinatorRunning={coordinatorRunning}
              activeThreadId={shownThreadId}
              seen={seen}
              handlers={{ onOpenThread: openThread, onReply: setReplyTarget, onJump: jump }}
            />
          </div>
        </div>

        <div className="conv-dock">
          <div className="conv-column">
            {notice && (
              <div className="notice notice-info">
                <span>{notice}</span>
              </div>
            )}
            {error && <div className="notice notice-error" role="alert"><span>{error}</span></div>}
            {digest && (digest.done.length > 0 || digest.failed.length > 0) && (
              <AwayDigestNotice digest={digest} onOpenThread={openThread} onClose={closeDigest} />
            )}
            {replyTarget && (
              <div className="reply-bar">
                <span className="reply-bar-text">
                  Replying to <strong>{replyTarget.label}</strong>
                  <span className="reply-bar-excerpt">{replyTarget.excerpt}</span>
                </span>
                <button type="button" className="icon-button tiny" aria-label="Cancel reply" onClick={() => setReplyTarget(undefined)}><X size={14} /></button>
              </div>
            )}
            {/* What waits on you is part of the composer: tinted bands on top of the same shell (app.md, "Project"). */}
            <div className={`composer-stack${state.decisions.length > 0 || state.approvals.length > 0 ? ' has-approval' : ''}`}>
              {state.decisions.map(decision => (
                <DecisionCard
                  key={decision.id}
                  decision={decision}
                  threadLabel={decision.threadId ? state.threads[decision.threadId]?.label : undefined}
                  onAnswer={choice => answerDecision(decision.id, choice)}
                  onOpenThread={openThread}
                />
              ))}
              {state.approvals.map(approval => (
                <ApprovalCard key={approval.id} approval={approval} onAnswer={(allow, once) => void answer(approval.id, allow, once)} />
              ))}
              <PromptBox
                inline
                placeholder={replyTarget ? `Reply to ${replyTarget.label}…` : items.length ? 'Message the project…' : 'Describe what needs to get done…'}
                onSubmit={text => send(text)}
                onInterruptSubmit={text => send(text, true)}
                onStop={() => void stopMessageTarget()}
                running={messageTargetRunning}
                allowWhileRunning
                autoFocusKey={replyTarget?.id ?? projectId}
              />
            </div>
          </div>
        </div>
        </>}
        </div>
      </main>
      {panelSlot && panel && createPortal(panel, panelSlot)}
      </ArtifactContext.Provider>
      </LinkContext.Provider>
  )
}

// ---------------------------------------------------------------------------
// The room
// ---------------------------------------------------------------------------

type Group =
  | { kind: 'user'; id: string; at: number; items: Array<Extract<MainItem, { kind: 'user' }>> }
  | { kind: 'agent'; id: string; at: number; items: MainItem[] }
  | { kind: 'threads'; id: string; at: number; item: Extract<MainItem, { kind: 'threads' }> }
  | { kind: 'git'; id: string; at: number; item: Extract<MainItem, { kind: 'git' }> }

const MOD = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'

/** How long one author can keep talking under the same head. */
const RUN_GAP_MS = 5 * 60_000

/** Runs of consecutive messages by one author, the way chat rooms group them. */
function group(items: readonly MainItem[]): Group[] {
  const out: Group[] = []
  for (const item of items) {
    if (item.kind === 'threads') {
      out.push({ kind: 'threads', id: item.id, at: item.at, item })
      continue
    }
    if (item.kind === 'git') {
      out.push({ kind: 'git', id: item.id, at: item.at, item })
      continue
    }
    const last = out.at(-1)
    const at = item.at
    if (item.kind === 'user') {
      if (last?.kind === 'user' && at - last.at < RUN_GAP_MS && sameDay(at, last.at)) last.items.push(item)
      else out.push({ kind: 'user', id: item.id, at, items: [item] })
      continue
    }
    if (last?.kind === 'agent' && at - last.at < RUN_GAP_MS && sameDay(at, last.at)) last.items.push(item)
    else out.push({ kind: 'agent', id: item.id, at, items: [item] })
  }
  return out
}

function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString()
}

function dayLabel(at: number, now = Date.now()): string {
  if (sameDay(at, now)) return 'Today'
  if (sameDay(at, now - 86_400_000)) return 'Yesterday'
  return new Date(at).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
}

interface RoomHandlers {
  onOpenThread: (id: string) => void
  onReply: (ref: ReplyRef) => void
  onJump: (ref: ReplyRef) => void
}

/**
 * The main conversation, task-first: your messages are bubbles on the right;
 * the coordinator's are plain text across the column, with no avatar or
 * bubble; where work was handed off, a link per thread opens it, with its
 * status light. Days are separated.
 */
function Room({
  workspace,
  items,
  state,
  coordinatorRunning,
  activeThreadId,
  seen,
  handlers,
}: {
  workspace: string
  items: readonly MainItem[]
  state: ProjectState
  coordinatorRunning: boolean
  activeThreadId: string | undefined
  seen: Readonly<Record<string, number>>
  handlers: RoomHandlers
}) {
  const groups = group(items)
  let previousDay: number | undefined
  return (
    <div className="timeline room">
      {groups.map(entry => {
        const showDay = previousDay === undefined || !sameDay(previousDay, entry.at)
        previousDay = entry.at
        const day = showDay ? <div key={`day-${entry.id}`} className="room-day" role="separator"><span>{dayLabel(entry.at)}</span></div> : null
        if (entry.kind === 'threads') {
          return [day, (
            <div key={entry.id} className="thread-stack room-threads">
              {entry.item.threadIds.map(id => (
                <ThreadCard key={id} state={state} threadId={id} active={id === activeThreadId} seen={seen} onOpen={handlers.onOpenThread} onReply={handlers.onReply} />
              ))}
            </div>
          )]
        }
        if (entry.kind === 'git') {
          return [day, <GitCard key={entry.id} resource={entry.item.resource} author={agentLabel(state, entry.item.resource.author)} />]
        }
        if (entry.kind === 'user') {
          return [
            day,
            <Run key={entry.id} side="user" at={entry.at}>
              {entry.items.map(item => (
                <div key={item.id} className="room-bubble reactable" tabIndex={-1}>
                  <div id={`msg-${item.id}`} className="room-message">
                    {item.replyTo.map(ref => <ReplyChip key={ref.id} reply={ref} onJump={handlers.onJump} />)}
                    <Markdown text={item.text} breaks />
                  </div>
                  <Reactions workspace={workspace} state={state} messageId={item.id} align="end" />
                </div>
              ))}
            </Run>,
          ]
        }
        return [
          day,
          <Run key={entry.id} side="agent" at={entry.at}>
            {entry.items.map(item => {
              switch (item.kind) {
                case 'coordinator':
                  return (
                    <div key={item.id} id={`msg-${item.id}`} className="room-message main-message reactable" tabIndex={-1}>
                      {item.replyTo.map(ref => <ReplyChip key={ref.id} reply={ref} onJump={handlers.onJump} />)}
                      {item.text.trim() && <Markdown text={item.text} />}
                      <ArtifactCards workspace={workspace} projectId={state.project.id} artifacts={artifactsFor(state, item.refs)} />
                      <Reactions workspace={workspace} state={state} messageId={item.id} />
                      <div className="turn-actions">
                        <button
                          type="button"
                          className="text-button tiny"
                          aria-label="Reply to this message"
                          title="Reply to this message"
                          onClick={() => handlers.onReply({ id: item.id, who: 'coordinator', label: 'Coordinator', agentId: state.coordinatorId, excerpt: plainPreview(item.text, 110), inMain: true })}
                        >
                          Reply
                        </button>
                      </div>
                    </div>
                  )
                default:
                  return null
              }
            })}
          </Run>,
        ]
      })}
      {coordinatorRunning && (
        <div className="room-typing" role="status">
          <span className="thinking-dots" aria-hidden><i /><i /><i /></span>
          <span>Coordinating…</span>
        </div>
      )}
    </div>
  )
}

/** "↩ Audit math module: Found one bug…" — what a message is answering. */
export function ReplyChip({ reply, onJump, align = 'start' }: { reply: ReplyRef; onJump: (ref: ReplyRef) => void; align?: 'start' | 'end' }) {
  return (
    <button
      type="button"
      className={`reply-chip align-${align} who-${reply.who}`}
      onClick={() => onJump(reply)}
      aria-label={`Jump to message from ${reply.label}: ${reply.excerpt}`}
      title={reply.inMain ? 'Jump to message' : reply.threadId ? 'Open thread' : undefined}
    >
      
      <span className="reply-chip-label">{reply.label}</span>
      <span className="reply-chip-text">{reply.excerpt}</span>
    </button>
  )
}

function ProjectEmpty({ name }: { name: string }) {
  return (
    <div className="empty-state">
      <h2>What should {name} get done?</h2>
      <p>Tell the coordinator what you need. Each focused task gets its own thread, linked here so you can open it; follow them all under Threads, and find what they make in the Library.</p>
    </div>
  )
}

/** How long the project must be out of sight before coming back shows a digest. */
const AWAY_MS = 60_000

/**
 * When the user left this project, if they are just back from an absence of at
 * least a minute: closing the window, switching projects or hiding the tab all
 * count. The time they were last here is kept per project in local storage.
 */
function useAwaySince(projectId: string): number | undefined {
  const key = `tnega.project.here.${projectId}`
  const [awayFrom, setAwayFrom] = useState<number | undefined>(undefined)
  useEffect(() => {
    const stamp = () => {
      try {
        localStorage.setItem(key, String(Date.now()))
      } catch {
        // Without storage there is no digest; nothing else depends on it.
      }
    }
    const back = () => {
      let last = Number.NaN
      try {
        last = Number(localStorage.getItem(key))
      } catch {
        // As above.
      }
      if (Number.isFinite(last) && last > 0 && Date.now() - last >= AWAY_MS) setAwayFrom(last)
      stamp()
    }
    back()
    const visibility = () => (document.visibilityState === 'hidden' ? stamp() : back())
    // While the user is here, keep the stamp fresh so a closed window still knows when they left.
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') stamp() }, 15_000)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', stamp)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', stamp)
      stamp()
    }
  }, [key])
  return awayFrom
}

/** "While you were away": the results that came in, once, linked to their threads. */
function AwayDigestNotice({ digest, onOpenThread, onClose }: {
  digest: AwayDigest
  onOpenThread: (threadId: string) => void
  onClose: () => void
}) {
  const rows: Array<{ thread: ThreadRecord; word: 'Done' | 'Failed' }> = [
    ...digest.done.map(thread => ({ thread, word: 'Done' as const })),
    ...digest.failed.map(thread => ({ thread, word: 'Failed' as const })),
  ]
  return (
    <div className="notice notice-info away-digest" role="status" aria-label="While you were away">
      <div className="away-digest-body">
        <strong>While you were away</strong>
        <ul className="away-digest-list">
          {rows.map(({ thread, word }) => (
            <li key={thread.id}>
              <button type="button" className="away-digest-thread" onClick={() => onOpenThread(thread.id)}>{thread.label}</button>
              {word === 'Failed' ? <Signal signal="you" /> : <span className="away-digest-word">{word}</span>}
            </li>
          ))}
        </ul>
      </div>
      <button type="button" className="button ghost small" onClick={onClose}>Mark read</button>
    </div>
  )
}

/** Per project: thread id → the `updatedAt` the user last saw when they opened it. */
function useSeenThreads(projectId: string): [Readonly<Record<string, number>>, (threadId: string, updatedAt: number) => void] {
  const key = `tnega.project.seen.${projectId}`
  const read = useCallback((): Record<string, number> => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
      if (!parsed || typeof parsed !== 'object') return {}
      return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => typeof entry[1] === 'number'))
    } catch {
      return {}
    }
  }, [key])
  const [seen, setSeen] = useState(read)
  useEffect(() => setSeen(read()), [read])
  const mark = useCallback((threadId: string, updatedAt: number) => {
    setSeen(current => {
      if ((current[threadId] ?? 0) >= updatedAt) return current
      const next = { ...current, [threadId]: updatedAt }
      try {
        localStorage.setItem(key, JSON.stringify(next))
      } catch {
        // Storage can be unavailable; unread dots then last for the session.
      }
      return next
    })
  }, [key])
  return [seen, mark]
}
