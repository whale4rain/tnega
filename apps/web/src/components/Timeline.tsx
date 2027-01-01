import { Check, ChevronDown, ChevronRight, X } from 'lucide-react'
import { memo, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { BRAND_CLOUD, BRAND_CLOUD_LIP } from '../lib/avatar'
import { useCopy } from '../lib/hooks'
import type { ProcessView } from '../lib/process-view'
import type { Block, Entry, SubagentView, ToolView } from '../lib/timeline'
import { formatDuration, formatTokens, presentLive, presentOutcome, presentRun, stringify } from '../lib/timeline'
import { officeFiles } from '../lib/office'
import { settleMarkdown, splitSettledMarkdown, useSmoothText } from '../lib/streaming'
import { codeModeOutput, needsAttention, presentTool, readableOutput, summarizeSteps } from '../lib/tools'
import { ImageStrip } from './ImageStrip'
import { splitPickedContext } from '../lib/browser-live'
import { fileName, splitAttachedFiles } from '../lib/attached-files'
import { LinkContext } from '../lib/links'
import { CodeBlock, Markdown, StreamingMarkdown } from './Markdown'
import { OfficeFiles } from './OfficeFiles'
import { ReplyOutputs } from './ReplyOutputs'
import { isReplyTool, parseAction, replyItems, type A2uiAction } from '../lib/reply'
import { useFileMenu } from './FileMenu'

const clockListeners = new Set<() => void>()
let clockTimer: ReturnType<typeof setInterval> | undefined
let clockNow = Date.now()
const noopUnsubscribe = () => {}
const subscribeIdle = () => noopUnsubscribe
const readStatic = () => 0

function subscribeClock(listener: () => void): () => void {
  if (clockListeners.size === 0) {
    clockNow = Date.now()
    clockTimer = setInterval(() => {
      clockNow = Date.now()
      for (const notify of clockListeners) notify()
    }, 1000)
  }
  clockListeners.add(listener)
  return () => {
    clockListeners.delete(listener)
    if (clockListeners.size === 0 && clockTimer !== undefined) {
      clearInterval(clockTimer)
      clockTimer = undefined
    }
  }
}

function readClock(): number {
  return clockNow
}

/** One shared 1s clock for every live turn and running step currently on screen. */
function useNow(active: boolean): number {
  return useSyncExternalStore(
    active ? subscribeClock : subscribeIdle,
    active ? readClock : readStatic,
    readStatic,
  )
}

/** "9s", "2m 05s", "4m", "1h 10m": how long a turn or a step took, as the boards write it. */
export function elapsed(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    const rest = seconds % 60
    return rest ? `${minutes}m ${String(rest).padStart(2, '0')}s` : `${minutes}m`
  }
  const hours = Math.floor(minutes / 60)
  return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`
}

export interface TimelineActions {
  onEdit?: (entryId: string, text: string) => void
  onRetry?: (entryId: string, text: string) => void
  onFork?: (messageId: string) => void
  onOpenSubagent?: (id: string, label: string) => void
  onOpenFile?: (path: string) => void
  /** Open an artifact the agent published as a side-panel tab. */
  onOpenArtifact?: (id: string, title: string) => void
  /** Show a file this turn changed in the Workbench diff. */
  onOpenChange?: (path: string) => void
  /** Send what a person did on an agent-rendered form, as their next message. */
  onUiAction?: (text: string) => void
}

/** Whose avatar the agent turns in this timeline wear. */
export interface TimelineAgent {
  id: string
  role?: 'coordinator' | 'agent'
}

/** Signals beyond the entries that shape the latest turn. */
export interface TimelineSky {
  /** An approval or question is waiting on the user. */
  waiting?: boolean
  /** Share of the context window in use, 0–1. */
  contextRatio?: number
}

/**
 * Memoized, like each turn in it: a long session renders hundreds of turns, and
 * a parent re-render that changes none of these props (a scroll, a keystroke,
 * a queue change) must not walk them again. Pass stable `actions`, `agent` and
 * `sky` objects for this to hold.
 */
export const Timeline = memo(function Timeline({ entries, running, actions, outcomeFirst = false, processView = 'steps', onProcessViewChange }: {
  entries: readonly Entry[]
  running: boolean
  actions: TimelineActions
  /** Kept for callers; replies carry no avatar or mark any more (app.md, "The frame"). */
  agent?: TimelineAgent | undefined
  sky?: TimelineSky | undefined
  /** Show each turn's answer and fold its steps (project threads). */
  outcomeFirst?: boolean
  /** While a turn streams: every step as it happens, or one progress line until the answer. */
  processView?: ProcessView
  /** Present when the live turn offers the switch at its foot. */
  onProcessViewChange?: ((value: ProcessView) => void) | undefined
}) {
  const lastAgent = findLastAgent(entries)
  const lastUser = findLastUser(entries)
  return (
    <div className="timeline">
      {entries.map((entry, index) => {
        switch (entry.kind) {
          case 'user':
            return (
              <UserMessage
                key={entry.id}
                entry={entry}
                editable={!running && !entry.local && Boolean(actions.onEdit)}
                isLast={entry.id === lastUser}
                actions={actions}
              />
            )
          case 'agent': {
            const next = entries[index + 1]
            // A form in this turn was answered by the message after it, or still waits when nothing came after.
            const answer = next?.kind === 'user' && parseAction(next.text) ? next.text : undefined
            return <AgentTurn key={entry.id} entry={entry} live={running && index === entries.length - 1} actions={actions} latest={entry.id === lastAgent} outcomeFirst={outcomeFirst} processView={processView} onProcessViewChange={onProcessViewChange} answerable={!running && index === entries.length - 1} answer={answer} />
          }
          case 'compaction':
            return <CompactionMarker key={entry.id} summary={entry.summary} tokensBefore={entry.tokensBefore} />
          case 'setting':
            return <SettingChange key={entry.id} text={entry.text} />
          case 'slash':
            return (
              <div key={entry.id} className="slash-result">
                <div className="slash-result-head">
                  <span className="kbd-like">{entry.command}</span>
                  {entry.args.length > 0 && <span className="slash-args">{entry.args.join(' ')}</span>}
                </div>
                {entry.result.kind === 'text'
                  ? <Markdown text={entry.result.text} />
                  : <CodeBlock code={stringify(entry.result.value)} language="json" />}
              </div>
            )
        }
      })}
    </div>
  )
})

function findLastUser(entries: readonly Entry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (entry?.kind === 'user') return entry.id
  }
  return undefined
}

// ---------------------------------------------------------------------------

const UserMessage = memo(function UserMessage({
  entry,
  editable,
  isLast,
  actions,
}: {
  entry: Extract<Entry, { kind: 'user' }>
  editable: boolean
  isLast: boolean
  actions: TimelineActions
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(entry.text)
  const [copied, copy] = useCopy()
  const picked = splitPickedContext(entry.text)
  const attached = splitAttachedFiles(picked.rest)
  const links = useContext(LinkContext)
  const action = parseAction(entry.text)

  if (editing) {
    const submit = () => {
      const text = draft.trim()
      if (!text) return
      setEditing(false)
      actions.onEdit?.(entry.id, text)
    }
    return (
      <div className="user-row">
        <div className="user-edit">
          <textarea
            value={draft}
            autoFocus
            rows={Math.min(10, Math.max(2, draft.split('\n').length))}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                submit()
              }
              if (event.key === 'Escape') setEditing(false)
            }}
          />
          <div className="user-edit-footer">
            <span className="muted small">Everything after this message will be replaced.</span>
            <button type="button" className="button ghost small" onClick={() => setEditing(false)}>Cancel</button>
            <button type="button" className="button primary small" onClick={submit} disabled={!draft.trim()}>Send</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className={`user-row${entry.pending ? ' is-pending' : ''}`}>
      {entry.steered && (
        <span className="user-steer-note" role={entry.pending ? 'status' : undefined}>
          {entry.pending ? 'Steering · the agent reads it at its next step' : 'Steered in'}
        </span>
      )}
      {entry.images?.length ? <ImageStrip images={entry.images} className="user-images" /> : null}
      {picked.contexts.length > 0 && (
        <div className="user-contexts">
          {picked.contexts.map((context, index) => (
            <span key={index} className="composer-context" title={context.text}>
              <span className="composer-context-label">{context.label}</span>
            </span>
          ))}
        </div>
      )}
      {attached.paths.length > 0 && (
        <div className="user-contexts">
          {attached.paths.map((path, index) => (
            <AttachedFileChip key={index} path={path} {...(links.openPath ? { onOpen: links.openPath } : {})} />
          ))}
        </div>
      )}
      {action
        ? <UiActionBubble action={action} />
        : attached.rest && <div className="user-bubble"><Markdown text={attached.rest} breaks /></div>}
      <div className="row-actions">
        <TextAction label={copied ? 'Copied' : 'Copy'} onClick={() => copy(entry.text)}>
          {copied ? 'Copied' : 'Copy'}
        </TextAction>
        {editable && !action && (
          <TextAction label="Edit and resend" onClick={() => { setDraft(entry.text); setEditing(true) }}>
            Edit
          </TextAction>
        )}
        {editable && isLast && actions.onRetry && (
          <TextAction label="Retry" onClick={() => actions.onRetry?.(entry.id, entry.text)}>
            Retry
          </TextAction>
        )}
      </div>
    </div>
  )
})

/** A button pressed on an agent's form: what was pressed, then the values sent with it. */
function UiActionBubble({ action }: { action: A2uiAction }) {
  const values = Object.entries(action.values).flatMap(([key, value]) => {
    const text = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : Array.isArray(value) ? value.join(', ') : value
    return text ? [[key, text] as const] : []
  })
  return (
    <div className="user-bubble ui-action-bubble">
      <div className="ui-action-label">{action.label}</div>
      {values.length > 0 && (
        <dl className="ui-action-values">
          {values.map(([key, text]) => (
            <div key={key}><dt>{key}</dt><dd>{text}</dd></div>
          ))}
        </dl>
      )}
    </div>
  )
}

/** A file sent with the message: its name, and a click opens it in the Workbench. */
function AttachedFileChip({ path, onOpen }: { path: string; onOpen?: (path: string) => void }) {
  const name = fileName(path)
  const content = (
    <>
      <span className="composer-context-label">{name}</span>
    </>
  )
  if (!onOpen) return <span className="composer-context composer-file" title={path}>{content}</span>
  return (
    <button type="button" className="composer-context composer-file" title={path} aria-label={`Open ${name}`} onClick={() => onOpen(path)}>
      {content}
    </button>
  )
}

/** A turn action: a round 32 button under the turn, shown on hover or keyboard focus (Umbrella conversation.md). */
/** A small word button under a message (app.md): "Copy", "Edit", "Retry". The label is its full name. */
function TextAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="turn-action" aria-label={label} onClick={onClick}>
      {children}
    </button>
  )
}

// ---------------------------------------------------------------------------

/** A thought, a tool call or a helper it started: the steps an agent takes between the words it says. */
type Step = Extract<Block, { kind: 'tool' | 'reasoning' | 'subagent' }>

type Segment =
  | { kind: 'steps'; id: string; steps: Step[] }
  | Exclude<Block, { kind: 'tool' | 'subagent' }>

/**
 * Consecutive thoughts and tool calls fold into one run of steps, so the
 * transcript reads as words and one quiet line between them (tnega-design
 * §5.1). A thought still being written stays on its own line so it can be
 * read as it streams; a run of one thought is just that thought.
 * `fold: 'tools'` keeps each thought on its own line and folds only the tool
 * calls between them; `fold: 'none'` lists every step (see `processSegments`).
 */
function segment(blocks: readonly Block[], { fold = 'steps' }: { fold?: 'steps' | 'tools' | 'none' } = {}): Segment[] {
  const out: Segment[] = []
  let run: Step[] = []
  const flush = () => {
    const only = run.length === 1 ? run[0] : undefined
    if (only?.kind === 'reasoning') out.push(only)
    else if (run.length) out.push({ kind: 'steps', id: run[0]!.id, steps: run })
    run = []
  }
  for (const block of blocks) {
    if (block.kind === 'tool' || block.kind === 'subagent' || (fold === 'steps' && block.kind === 'reasoning' && !block.streaming)) {
      run.push(block)
      if (fold === 'none') flush()
    } else {
      flush()
      out.push(block)
    }
  }
  flush()
  return out
}

/**
 * What an opened process fold lists. Narration stays as written and each run
 * of thoughts and tool calls between it folds to one line again, so a long
 * process reads as a few lines. A process that is one run already sits behind
 * the fold's own line, so opening it shows its thoughts, with the tool calls
 * between two thoughts folded to one line ("Read 2 files, ran a command").
 * Folding that to one line again would only add a click, so then every step
 * is listed.
 */
function processSegments(blocks: readonly Block[]): Segment[] {
  const single = (segments: Segment[]) => segments.length === 1 && segments[0]?.kind === 'steps'
  const folded = segment(blocks)
  if (!single(folded)) return folded
  const tools = segment(blocks, { fold: 'tools' })
  return single(tools) ? segment(blocks, { fold: 'none' }) : tools
}

function findLastAgent(entries: readonly Entry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.kind === 'agent') return entry.id
  }
  return undefined
}


const AgentTurn = memo(function AgentTurn({
  entry,
  live,
  actions,
  latest = false,
  outcomeFirst = false,
  processView = 'steps',
  onProcessViewChange,
  answerable = false,
  answer,
}: {
  entry: Extract<Entry, { kind: 'agent' }>
  live: boolean
  actions: TimelineActions
  /** The newest reply keeps its actions in view; older ones show them on hover. */
  latest?: boolean
  outcomeFirst?: boolean
  /** While the turn streams: every step, or one progress line (see `Timeline`). */
  processView?: ProcessView
  onProcessViewChange?: ((value: ProcessView) => void) | undefined
  /** The newest turn with nothing after it: a form it showed still takes an answer. */
  answerable?: boolean
  /** The user message right after this turn, when it answered one of its forms. */
  answer?: string | undefined
}) {
  // Sent files and forms are part of the answer, not steps: they show under it.
  const replies = useMemo(() => replyItems(entry.blocks), [entry.blocks])
  const shown = useMemo(
    () => (replies.length ? { ...entry, blocks: entry.blocks.filter(block => !(block.kind === 'tool' && isReplyTool(block.tool))) } : entry),
    [entry, replies.length],
  )
  const presentation = useMemo(() => present(shown, live, outcomeFirst, processView), [shown, live, outcomeFirst, processView])
  const segments = useMemo(() => segment(presentation.visible), [presentation.visible])
  const [processOpen, setProcessOpen] = useState(false)
  const [stepsShut, setStepsShut] = useState(false)
  const wasLiveRef = useRef(live)
  const [settled, setSettled] = useState(false)
  useEffect(() => {
    if (wasLiveRef.current && !live) setSettled(true)
    else if (!wasLiveRef.current && live) setSettled(false)
    wasLiveRef.current = live
  }, [live])
  const [copied, copy] = useCopy()
  const text = useMemo(() => entry.blocks.filter(b => b.kind === 'text').map(b => b.text).join('\n\n'), [entry.blocks])
  const last = entry.blocks.at(-1)
  // A running step or reply text already shows activity; otherwise say the model is working. Text
  // that just finished counts too: a "Working" line flashing under the answer in the moment before the
  // run ends only made the transcript jump.
  const thinking = live && presentation.process.length === 0
    && last?.kind !== 'text'
    && !(last?.kind === 'tool' && last.tool.status === 'running')
    && !(last?.kind === 'subagent' && (last.agent.status === 'running' || last.agent.status === 'starting'))
  // Produced files stay visible even when the tools that wrote them fold into the process.
  const files = useMemo(() => (live ? [] : officeFiles(entry.blocks)), [live, entry.blocks])

  const renderSegment = (seg: Segment) => {
    switch (seg.kind) {
      case 'text':
        return (
          seg.streaming && live
            ? <StreamingText key={seg.id} text={seg.text} />
            : <div key={seg.id}><Markdown text={seg.text} /></div>
        )
      case 'steps':
        return <StepGroup key={seg.id} steps={seg.steps} live={live} onOpenSubagent={actions.onOpenSubagent} />
      case 'files':
        return <EditedFiles key={seg.id} files={seg.files} onOpen={actions.onOpenChange} />
      case 'notice':
        return <Notice key={seg.id} tone={seg.tone} text={seg.text} />
      case 'setting':
        return <SettingLine key={seg.id} text={seg.text} />
      case 'reasoning':
        return <Thought key={seg.id} text={seg.text} streaming={live && seg.streaming === true} {...(seg.durationMs !== undefined ? { durationMs: seg.durationMs } : {})} />
    }
  }

  // The live turn's steps fold with the reader's process view, kept between turns; elsewhere the fold is this turn's own.
  const viewToggle = live && !outcomeFirst && onProcessViewChange ? onProcessViewChange : undefined
  const foldOpen = viewToggle ? processView !== 'answer' : processOpen
  const toggleFold = () => (viewToggle ? viewToggle(processView === 'answer' ? 'steps' : 'answer') : setProcessOpen(value => !value))
  // While steps are what the turn does now, they stand open under one "Working · 1m 12s" line (layer 3).
  const current = live && segments.at(-1)?.kind === 'steps' ? segments.at(-1) : undefined
  const stepsOpen = viewToggle ? processView !== 'answer' : !stepsShut
  const toggleSteps = () => (viewToggle ? viewToggle('answer') : setStepsShut(value => !value))
  const before = current ? segments.slice(0, -1) : segments
  const currentProcessTool = live ? findRunningTool(presentation.process) : undefined
  const currentStepTool = live && current?.kind === 'steps' ? findRunningTool(current.steps) : undefined

  return (
    <div className={`agent-turn turn${live ? ' is-live' : ''}${latest ? ' is-latest' : ''}${settled ? ' turn-settled' : ''}`}>
      <div className="agent-body">
        {presentation.process.length > 0 && (
          <div className={`tool-group process${foldOpen ? ' open' : ''}${live ? ' is-live' : ''}`}>
            {live
              ? <WorkingHead startedAt={entry.startedAt} open={foldOpen} onToggle={toggleFold} currentStep={currentProcessTool} />
              : <ProcessHead blocks={presentation.process} took={turnTook(entry)} open={foldOpen} onToggle={toggleFold} />}
            {foldOpen && <div className="tool-group-list run-process-list">{processSegments(presentation.process).map(renderSegment)}</div>}
          </div>
        )}
        {before.map(renderSegment)}
        {current?.kind === 'steps' && (
          <div className="tool-group process open is-live">
            <WorkingHead startedAt={entry.startedAt} open={stepsOpen} onToggle={toggleSteps} currentStep={currentStepTool} />
            {stepsOpen && (
              <div className="tool-group-list">
                {current.steps.map(item => <StepItem key={item.id} item={item} onOpenSubagent={actions.onOpenSubagent} />)}
              </div>
            )}
          </div>
        )}
        {replies.length > 0 && <ReplyOutputs items={replies} onOpen={actions.onOpenFile} onOpenArtifact={actions.onOpenArtifact} answerable={answerable} answer={answer} onAction={actions.onUiAction} />}
        {files.length > 0 && <OfficeFiles files={files} onOpen={actions.onOpenFile} />}
        {thinking && <ThinkingLine hasContent={entry.blocks.length > 0} startedAt={entry.startedAt} />}
        {!live && (text || entry.forkId) && (
          <div className="turn-actions">
            {text && (
              <TextAction label={copied ? 'Copied' : 'Copy response'} onClick={() => copy(text)}>
                {copied ? 'Copied' : 'Copy'}
              </TextAction>
            )}
            {entry.forkId && actions.onFork && (
              <button
                type="button"
                className="turn-action turn-action-fork"
                title="Start a new session that continues from this reply"
                onClick={() => actions.onFork?.(entry.forkId!)}
              >
                Fork from here
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
})

/**
 * Finished turns with a run summary keep it; everything else folds outcome-first.
 * A streaming turn shows its steps, unless the reader asked for the quiet live
 * view: then only the one progress line and the answer's arrival stay in view.
 */
function present(entry: Extract<Entry, { kind: 'agent' }>, live: boolean, outcomeFirst: boolean, processView: ProcessView): { process: Block[]; visible: Block[] } {
  if (outcomeFirst) return presentOutcome(entry, live)
  if (live) return processView === 'answer' ? presentOutcome(entry, true) : presentLive(entry)
  const run = presentRun(entry)
  return run.process.length ? run : presentOutcome(entry, false)
}

/** How long a finished turn worked, from its first event to its end, when both are known. */
function turnTook(entry: Extract<Entry, { kind: 'agent' }>): number | undefined {
  return entry.startedAt !== undefined && entry.endedAt !== undefined && entry.endedAt >= entry.startedAt
    ? entry.endedAt - entry.startedAt : undefined
}

/** Miniature 16px soft ink cloud (uncut cumulus with base lip) for kinetic wait motion. */
function LivingCloud({ puffed = false }: { puffed?: boolean }) {
  const shade = `living-cloud-shade-${useId().replace(/:/g, '')}`
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 64 64"
      className={`living-cloud${puffed ? ' is-puffed' : ''}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={shade} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--brand-cloud-top)' }} />
          <stop offset="1" style={{ stopColor: 'var(--brand-cloud-bottom)' }} />
        </linearGradient>
      </defs>
      <g className="living-cloud-top">
        <path className="living-cloud-body" d={BRAND_CLOUD} fill={`url(#${shade})`} />
        <path className="living-cloud-base" d={BRAND_CLOUD_LIP} fill="none" style={{ stroke: 'var(--brand-cloud-lip)' }} strokeWidth="3.0" strokeLinecap="round" />
      </g>
    </svg>
  )
}

function findRunningTool(blocks: readonly Block[]): ToolView | undefined {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block?.kind === 'tool' && block.tool.status === 'running') return block.tool
  }
  return undefined
}

/**
 * The live turn's one line (layer 3): "Working · 1m 12s", its clock running.
 * Its chevron folds the steps under it; the choice stays for later turns.
 */
function WorkingHead({ startedAt, open, onToggle, currentStep }: {
  startedAt: number | undefined
  open: boolean
  onToggle: () => void
  currentStep?: ToolView | undefined
}) {
  const now = useNow(startedAt !== undefined)
  const time = startedAt !== undefined ? elapsed(Math.max(0, now - startedAt)) : undefined
  const presented = !open && currentStep ? presentTool(currentStep) : undefined
  const stepText = presented ? `${presented.verb}${presented.target ? ` ${presented.target}` : ''}` : undefined
  return (
    <button
      type="button"
      className="tool-group-head step-line working-head"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={`Working${time ? ` for ${time}` : ''}${stepText ? `, ${stepText}` : ''}, ${open ? 'hide' : 'show'} steps`}
    >
      <LivingCloud />
      <span className="working-title">Working{time ? ` · ${time}` : ''}</span>
      {stepText && <span className="working-current">· {stepText}</span>}
      <ChevronDown size={14} className="chevron" aria-hidden />
    </button>
  )
}

/**
 * The one line a finished turn's process folds to (layer 2): "Worked for 4m ·
 * read 12 files, ran 3 commands ›", or what was done when the time is unknown.
 */
function ProcessHead({ blocks, took, open, onToggle }: { blocks: readonly Block[]; took: number | undefined; open: boolean; onToggle: () => void }) {
  const tools = blocks.flatMap(block => (block.kind === 'tool' ? [block.tool] : []))
  const helpers = blocks.filter(block => block.kind === 'subagent').length
  const thoughts = blocks.filter(block => block.kind === 'reasoning').length
  const failed = tools.filter(needsAttention).length
  const words = [
    ...(tools.length ? [summarizeSteps(tools)] : []),
    ...(helpers ? [`${helpers} ${helpers === 1 ? 'helper' : 'helpers'}`] : []),
  ].join(', ')
  const time = took ?? stepsDuration(blocks)
  const title = time !== undefined && time >= 1000
    ? `Worked for ${elapsed(time)}${words ? ` · ${lowerFirst(words)}` : ''}`
    : words || (thoughts ? thoughtTitle(stepsDuration(blocks)) : 'Show details')
  return (
    <button
      type="button"
      className="tool-group-head step-line"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={`${title}${failed ? `, ${failed} of ${tools.length} failed` : ''}`}
    >
      <span className="tool-group-title">{title}</span>
      {failed > 0 && <span className="step-failed">· {tools.length > 1 ? `${failed} of ${tools.length} failed` : 'failed'}</span>}
      <ChevronRight size={14} className="chevron" aria-hidden />
    </button>
  )
}

function lowerFirst(text: string): string {
  return text ? text[0]!.toLowerCase() + text.slice(1) : text
}

/** What follows a step line's words: failures written out in --danger, then the time it took. */
function StepTail({ failed, total, duration }: { failed: number; total: number; duration: number | undefined }) {
  return (
    <>
      {failed > 0 && <span className="step-failed">· {total > 1 ? `${failed} of ${total} failed` : 'failed'}</span>}
      {total > 0 && duration !== undefined && <span className="tool-duration">· {formatDuration(duration)}</span>}
    </>
  )
}

/** How long a run of steps took: its tool calls plus its thinking. */
function stepsDuration(blocks: readonly Block[]): number | undefined {
  let total = 0
  let known = false
  for (const block of blocks) {
    const ms = block.kind === 'tool' ? block.tool.durationMs : block.kind === 'reasoning' ? block.durationMs : undefined
    if (ms === undefined) continue
    total += ms
    known = true
  }
  return known ? total : undefined
}

function thoughtTitle(durationMs: number | undefined): string {
  return durationMs !== undefined && durationMs >= 1000 ? `Thought for ${formatDuration(durationMs)}` : 'Thought'
}

/**
 * The model's visible reasoning. It reads as it is written, then folds to one
 * line ("Thought for 8s") once the answer begins; opening it is a choice.
 */
function Thought({ text, streaming, durationMs, startedAt }: { text: string; streaming: boolean; durationMs?: number; startedAt?: number }) {
  const [chosen, setChosen] = useState<boolean | undefined>(undefined)
  const open = chosen ?? streaming
  const body = useRef<HTMLDivElement>(null)
  const mountRef = useRef(Date.now())
  const now = useNow(streaming)
  const anchor = startedAt !== undefined && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : mountRef.current
  const streamingMs = streaming ? Math.max(0, now - anchor) : 0
  useEffect(() => {
    // Follow the newest line while it streams, like a terminal tail.
    if (streaming && open && body.current) body.current.scrollTop = body.current.scrollHeight
  }, [text, streaming, open])
  const title = streaming ? 'Thinking' : thoughtTitle(durationMs)
  return (
    <div className={`thought${open ? ' open' : ''}${streaming ? ' is-live' : ''}`}>
      <button type="button" className="thought-head step-line" aria-expanded={open} onClick={() => setChosen(!open)}>
        <span className={`thought-title${streaming ? ' shimmer' : ''}`}>{title}</span>
        {streaming && streamingMs >= 1000 && <span className="thought-elapsed">· {elapsed(streamingMs)}</span>}
        <ChevronRight size={14} className="chevron" aria-hidden />
      </button>
      {open && <div ref={body} className={`thought-body${streaming ? ' is-live' : ''}`}>{text}</div>}
    </div>
  )
}

/**
 * A reply that is still arriving (umbrella/conversation.md, Streaming): revealed at an even pace, with
 * half-written Markdown held back until it closes, so no raw `**` or pipes flash on screen.
 */
function StreamingText({ text }: { text: string }) {
  const shown = useSmoothText(text, true)
  const { settled, active } = useMemo(() => splitSettledMarkdown(shown), [shown])
  const activeSettled = useMemo(() => settleMarkdown(active), [active])
  return (
    <div className="streaming">
      <StreamingMarkdown settled={settled} active={activeSettled} />
    </div>
  )
}

const INITIAL_PHRASES = [
  'Thinking',
  'Gathering thoughts',
  'Weighing the details',
  'Mapping a path',
  'Composing an answer',
] as const

const WORKING_PHRASES = [
  'Working',
  'Reading the results',
  'Connecting the pieces',
  'Checking the details',
  'Putting it together',
] as const

function ThinkingLine({ hasContent, startedAt }: { hasContent: boolean; startedAt?: number | undefined }) {
  const mountRef = useRef(Date.now())
  const now = useNow(true)
  const [clickOffset, setClickOffset] = useState(0)
  const [puffed, setPuffed] = useState(false)
  const puffTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    if (puffTimerRef.current !== undefined) clearTimeout(puffTimerRef.current)
  }, [])

  const anchor = startedAt !== undefined && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : mountRef.current
  const waitMs = Math.max(0, now - anchor)
  const phrases = hasContent ? WORKING_PHRASES : INITIAL_PHRASES
  const autoIndex = waitMs < 3000 ? 0 : (1 + Math.floor((waitMs - 3000) / 4500)) % phrases.length
  const phrase = phrases[(autoIndex + clickOffset) % phrases.length]!

  const handlePuff = () => {
    setClickOffset(count => count + 1)
    if (puffTimerRef.current !== undefined) clearTimeout(puffTimerRef.current)
    setPuffed(true)
    puffTimerRef.current = setTimeout(() => {
      setPuffed(false)
      puffTimerRef.current = undefined
    }, 360)
  }

  return (
    <div className="thinking thinking-live step-line" role="status">
      <button
        type="button"
        className="living-cloud-button"
        onMouseDown={event => event.preventDefault()}
        onClick={handlePuff}
        aria-label="Show next status phrase"
      >
        <LivingCloud puffed={puffed} />
      </button>
      <span key={phrase} className="thinking-phrase shimmer">{phrase}</span>
      {waitMs >= 7000 && <span className="thinking-elapsed">· {elapsed(waitMs)}</span>}
    </div>
  )
}

/** The word that leads a notice: what kind of thing it is, said rather than drawn (app.md). */
const NOTICE_WORD = { info: 'Note', warn: 'Warning', error: 'Failed' } as const

/**
 * Something the agent's run wants you to know: one white card, the kind in one word ("Note",
 * "Warning", "Failed") and a sentence.
 */
function Notice({ tone, text }: { tone: 'info' | 'warn' | 'error'; text: string }) {
  return (
    <div className={`notice-card is-${tone}`}>
      <span className="notice-word">{NOTICE_WORD[tone]}</span>
      <span className="notice-text">{text}</span>
    </div>
  )
}

/** A setting changed while the turn ran: one quiet line, not a notice box. */
function SettingLine({ text }: { text: string }) {
  return (
    <div className="setting-line" role="note">
      <span>{text}</span>
    </div>
  )
}

/** A setting changed between turns: a quiet rule across the conversation. */
function SettingChange({ text }: { text: string }) {
  return (
    <div className="setting-change" role="note">
      <span className="setting-change-label">
        {text}
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------

/**
 * A run of steps. One tool call is its own row; anything more folds to one
 * line with one mark for the whole group (done, working while any runs,
 * failed if any failed): the current step while it runs, then what was done
 * and how long it took. Opened, the steps are flat rows indented under the line.
 */
function StepGroup({ steps, live, onOpenSubagent }: { steps: Step[]; live: boolean; onOpenSubagent?: ((id: string, label: string) => void) | undefined }) {
  const [open, setOpen] = useState(false)
  const only = steps.length === 1 ? steps[0] : undefined
  if (only?.kind === 'tool') {
    return <div className="tool-group single"><ToolRow tool={only.tool} /></div>
  }
  if (only?.kind === 'subagent') {
    return <div className="tool-group single"><SubagentCard agent={only.agent} onOpen={onOpenSubagent} /></div>
  }

  const tools = steps.flatMap(step => (step.kind === 'tool' ? [step.tool] : []))
  const helpers = steps.filter(step => step.kind === 'subagent').length
  const running = tools.some(tool => tool.status === 'running')
  const failed = tools.filter(needsAttention).length
  // While steps run, the folded line names the current one, like a status bar.
  const current = live ? [...tools].reverse().find(tool => tool.status === 'running') : undefined
  const step = current ? presentTool(current) : undefined
  const duration = running ? undefined : stepsDuration(steps)
  const done = [...(tools.length ? [summarizeSteps(tools)] : []), ...(helpers ? [`${helpers === 1 ? 'a helper' : `${helpers} helpers`}`] : [])].join(', ')
  const title = step ? step.verb : done ? done[0]!.toUpperCase() + done.slice(1) : thoughtTitle(duration)
  const count = `${tools.length} ${tools.length === 1 ? 'step' : 'steps'}`
  const label = step
    ? `${step.verb}${step.target ? ` ${step.target}` : ''}${tools.length > 1 ? `, ${count}` : ''}, Running`
    : `${title}${failed ? `, ${failed} failed` : ''}${running ? ', Running' : ''}`

  return (
    <div className={`tool-group${open ? ' open' : ''}${current ? ' is-live' : ''}`}>
      <button type="button" className="tool-group-head step-line" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={label}
        title={step?.target ? `${step.verb} ${step.fullTarget ?? step.target}` : undefined}>
        <span className={`tool-group-title${current ? ' shimmer' : ''}`}>{title}</span>
        {/* A long command shrinks to an ellipsis instead of pushing the line wider. */}
        {step?.target && <span className="tool-target">{step.target}</span>}
        {step && tools.length > 1 && <span className="tool-group-summary">· {count}</span>}
        <StepTail failed={failed} total={tools.length} duration={duration} />
        <ChevronRight size={14} className="chevron" aria-hidden />
      </button>
      {open && (
        <div className="tool-group-list">
          {steps.map(item => <StepItem key={item.id} item={item} onOpenSubagent={onOpenSubagent} />)}
        </div>
      )}
    </div>
  )
}

/** One row of a run of steps: a tool call, a helper, or a thought. */
function StepItem({ item, onOpenSubagent }: { item: Step; onOpenSubagent?: ((id: string, label: string) => void) | undefined }) {
  if (item.kind === 'tool') return <ToolRow tool={item.tool} />
  if (item.kind === 'subagent') return <SubagentCard agent={item.agent} onOpen={onOpenSubagent} />
  return <Thought text={item.text} streaming={false} {...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {})} />
}

/** One line of what a failure said, after its step's words. */
function failureReason(tool: ToolView): string {
  const line = (tool.error ?? 'Failed').split('\n').find(each => each.trim())?.trim() ?? 'Failed'
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/** The last two lines a failed command printed, shown under its row (layer 2). */
function failureTail(tool: ToolView): string[] {
  if (tool.name !== 'shell') return []
  const text = readableOutput(tool.output).text || tool.error || ''
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim())
  return lines.slice(-2).map(line => (line.length > 120 ? `${line.slice(0, 119)}…` : line))
}

/** A step's mark: a check once done, a dark dot while it runs, a cross when it failed. */
function StepMark({ status }: { status: 'done' | 'running' | 'failed' }) {
  if (status === 'running') return <span className="step-mark step-dot" aria-hidden />
  const Icon = status === 'failed' ? X : Check
  return <Icon size={13} strokeWidth={1.75} className={`step-mark is-${status}`} aria-hidden />
}

/**
 * One step: its mark, the verb in a column, the target in mono and, when it
 * failed in a way a person must act on, the reason at the right in --danger.
 * Opening it turns the row sunken and shows the full input and output inside.
 */
function ToolRow({ tool }: { tool: ToolView }) {
  const [open, setOpen] = useState<boolean | undefined>(undefined)
  const expanded = open ?? (tool.name === 'run_code' && tool.status === 'running')
  const { verb, target, fullTarget } = presentTool(tool)
  const children = tool.children ?? []
  const running = children.filter(child => child.status === 'running').length
  const failed = children.filter(needsAttention).length
  const completed = children.filter(child => child.status !== 'running').length
  const attention = needsAttention(tool)
  // A model-facing error looks like any finished call; its detail still shows the message.
  const status = tool.status === 'error' && !attention ? 'note' : tool.status
  // A command reads as itself, in mono (docs/design/app.md, "Chat"); other steps as words.
  const command = tool.name === 'shell' && target !== undefined
  const now = useNow(tool.status === 'running' && tool.startedAt !== undefined)
  const runningMs = tool.status === 'running' && tool.startedAt !== undefined ? Math.max(0, now - tool.startedAt) : 0
  const time = tool.status === 'running'
    ? tool.startedAt !== undefined ? elapsed(runningMs) : undefined
    : tool.durationMs !== undefined ? elapsed(tool.durationMs) : undefined
  const longRunning = tool.status === 'running' && runningMs >= 5000
  // Any failed call shows its cross and, for a command, the last lines it printed: the agent may
  // handle it, but the reader sees what broke (layer 2).
  const tail = tool.status === 'error' && !expanded ? failureTail(tool) : []
  return (
    <div className={`tool-row status-${status}${expanded ? ' open' : ''}`}>
      <button type="button" className="tool-row-head" onClick={() => setOpen(!expanded)} aria-expanded={expanded}
        title={target ? `${verb} ${fullTarget ?? target}` : undefined} aria-label={`${verb}${target ? ` ${target}` : ''}${children.length ? `, ${children.length} tool calls, ${completed} done, ${running} running, ${failed} failed` : ''}${tool.status === 'running' ? ', Running' : attention ? ', Failed' : status === 'note' ? ', Returned an error to the agent' : ''}`}>
        <StepMark status={tool.status === 'running' ? 'running' : tool.status === 'error' ? 'failed' : 'done'} />
        {!command && <span className="tool-verb">{verb}</span>}
        {target && <span className={command ? 'tool-target tool-command' : 'tool-target'}>{target}</span>}
        {children.length ? <span className="tool-group-summary">· {children.length} tool {children.length === 1 ? 'call' : 'calls'}{running ? ` · ${running} running` : ''}{failed ? ` · ${failed} failed` : ''}</span> : null}
        {attention && !expanded && <span className="tool-reason">· {failureReason(tool)}</span>}
        {longRunning && <span className="tool-long-hint">· still running</span>}
        <span className="tool-meta">
          {time && <span className="tool-duration">{time}</span>}
        </span>
      </button>
      {tail.length > 0 && <pre className="step-tail">{tail.join('\n')}</pre>}
      {expanded && <ToolDetail tool={tool} />}
    </div>
  )
}

function ToolDetail({ tool }: { tool: ToolView }) {
  const args = tool.args
  const code = tool.name === 'run_code' && args && typeof args === 'object' && 'code' in args && typeof args.code === 'string'
    ? args.code : undefined
  const command = args && typeof args === 'object' && typeof (args as Record<string, unknown>).command === 'string'
    ? (args as Record<string, string>).command
    : undefined
  const output = readableOutput(tool.output)
  const codeOutput = tool.name === 'run_code' ? codeModeOutput(tool.output) : undefined
  return (
    <div className="tool-detail">
      <div className="tool-detail-label">{tool.name}</div>
      {code !== undefined
        ? <CodeBlock code={code} language="javascript" />
        : command !== undefined
        ? <CodeBlock code={command} language="shell" />
        : args !== undefined && <CodeBlock code={stringify(args)} language="json" />}
      {tool.error && (needsAttention(tool) ? (
        <>
          <div className="tool-detail-label danger">Error</div>
          <pre className="tool-output error">{tool.error}</pre>
        </>
      ) : (
        <>
          <div className="tool-detail-label">Returned to the agent</div>
          <pre className="tool-output">{tool.error}</pre>
        </>
      ))}
      {codeOutput && codeOutput.blocks.length > 0 && (
        <>
          <div className="tool-detail-label">Output</div>
          {codeOutput.blocks.map((text, index) => <pre key={index} className="tool-output ptc-output-block">{text}</pre>)}
        </>
      )}
      {codeOutput?.value !== undefined && (
        <>
          <div className="tool-detail-label">Return value</div>
          <pre className="tool-output">{readableOutput(codeOutput.value).text}</pre>
        </>
      )}
      {!codeOutput && output.text && (
        <>
          <div className="tool-detail-label">Output</div>
          <pre className="tool-output">{output.text}</pre>
        </>
      )}
      {tool.images?.length ? (
        <>
          <div className="tool-detail-label">Images</div>
          <ImageStrip images={tool.images} />
        </>
      ) : null}
      {tool.status === 'running' && <div className="muted small">Waiting for result…</div>}
      {tool.children?.length ? (
        <div className="ptc-tool-children">
          <div className="tool-detail-label">Tool calls</div>
          {tool.children.map(child => <ToolRow key={child.callId} tool={child} />)}
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------

const SUBAGENT_STATUS: Record<SubagentView['status'], string> = {
  starting: 'starting',
  running: 'working',
  ready: 'finished',
  failed: 'failed',
}

/**
 * A helper the agent started: one step row (its mark, its name, what it does
 * in grey, Open). Its last reply is layer 4: the row opens to show it.
 */
function SubagentCard({ agent, onOpen }: { agent: SubagentView; onOpen?: ((id: string, label: string) => void) | undefined }) {
  const [open, setOpen] = useState(false)
  const latest = agent.replies.at(-1)
  const working = agent.status === 'running' || agent.status === 'starting'
  const detail = agent.error ? failureLine(agent.error) : agent.task && agent.task !== agent.label ? agent.task : SUBAGENT_STATUS[agent.status]
  return (
    <div className={`tool-row helper-row status-${working ? 'running' : agent.status === 'failed' ? 'error' : 'ok'}${open ? ' open' : ''}`}>
      <div className="helper-line">
        <button type="button" className="tool-row-head" aria-expanded={open} disabled={!latest && !agent.error}
          aria-label={`Helper ${agent.label}, ${SUBAGENT_STATUS[agent.status]}`} onClick={() => setOpen(value => !value)}>
          <StepMark status={working ? 'running' : agent.status === 'failed' ? 'failed' : 'done'} />
          <span className="tool-verb">{agent.label}</span>
          <span className="tool-reason">· {detail}</span>
        </button>
        {agent.id && onOpen && (
          <button type="button" className="text-button step-action" aria-label={`Open transcript of ${agent.label}`} onClick={() => onOpen(agent.id!, agent.label)}>
            Open
          </button>
        )}
      </div>
      {open && (
        <div className="tool-detail">
          {agent.error && <Notice tone="error" text={agent.error} />}
          {latest && <div className="subagent-reply"><Markdown text={latest.length > 1200 ? `${latest.slice(0, 1200)}…` : latest} /></div>}
        </div>
      )}
    </div>
  )
}

function failureLine(text: string): string {
  const line = text.split('\n').find(each => each.trim())?.trim() ?? text
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/**
 * Files this turn changed (layer 2): one card, "Edited 3 files" over their
 * names in grey and the line counts at the right. It opens the first change;
 * the side panel's Changes tab holds the rest (layer 4).
 */
function EditedFiles({ files, onOpen }: { files: Array<{ path: string; additions?: number; deletions?: number }>; onOpen?: ((path: string) => void) | undefined }) {
  const { show, menu } = useFileMenu()
  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  const counted = files.some(file => file.additions !== undefined || file.deletions !== undefined)
  const first = files[0]
  const title = files.length === 1 ? 'Edited 1 file' : `Edited ${files.length} files`
  const names = files.map(file => fileName(file.path))
  const shown = names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', ')
  const body = (
    <>
      <span className="files-card-words">
        <span className="files-card-title">{title}</span>
        <span className="files-card-names" title={files.map(file => file.path).join('\n')}>{shown}</span>
      </span>
      {counted && <span className="files-card-counts"><span className="diff-add">+{additions}</span> <span className="diff-del">−{deletions}</span></span>}
    </>
  )
  return (
    <div className="files-card">
      {menu}
      {onOpen && first
        ? <button type="button" className="files-card-open" aria-label={`${title}: ${names.join(', ')}. Review changes`}
            onClick={() => onOpen(first.path)} onContextMenu={event => show(event, first.path)}>{body}</button>
        : <div className="files-card-open">{body}</div>}
    </div>
  )
}

function CompactionMarker({ summary, tokensBefore }: { summary: string; tokensBefore?: number | undefined }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="compaction">
      <button type="button" className="compaction-rule" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        <span className="compaction-line" />
        <span className="compaction-label">
          Context compacted{tokensBefore ? ` · ${formatTokens(tokensBefore)} tokens summarized` : ''}
          <ChevronRight size={12} className={`chevron${open ? ' rotated' : ''}`} />
        </span>
        <span className="compaction-line" />
      </button>
      {open && summary && <div className="compaction-summary"><Markdown text={summary} /></div>}
    </div>
  )
}
