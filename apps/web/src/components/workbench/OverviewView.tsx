import { Check, FileText, PenLine, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type BackgroundJob, type BackgroundProcess } from '../../lib/api'
import { isLive, mergeTasks, shortUrl, taskMeta } from '../../lib/background-tasks'
import { fileName } from '../../lib/office'
import { useOverview, type RunOverview } from '../../lib/run-overview'
import { formatTokens } from '../../lib/timeline'
import type { ContextComposition, SessionContextReport } from '../../lib/types'
import { Signal } from '../Signal'

/** How often the Overview re-reads background work and the context while it is on screen. */
const REFRESH_MS = 4_000

/** The four kinds the context meter colours (docs/design/app.md, "Side panel"). */
export const METER_KINDS = [
  { key: 'system', label: 'System', parts: ['system', 'tools'] },
  { key: 'tools', label: 'Tool output', parts: ['results'] },
  { key: 'files', label: 'Files and memory', parts: ['injected'] },
  { key: 'chat', label: 'Chat', parts: ['user', 'assistant'] },
] as const satisfies ReadonlyArray<{ key: string; label: string; parts: ReadonlyArray<keyof ContextComposition> }>

/**
 * The side panel's first tab: what this task is doing, at a glance. Plan,
 * what it made, its helpers, what runs in the background and what went
 * wrong, each a short list; the context meter pinned at the foot.
 */
export function OverviewView({ workspace, sessionId, visible, onOpenChanges, onOpenFile, onOpenHelper, onOpenContext }: {
  workspace: string
  sessionId: string | undefined
  visible: boolean
  onOpenChanges: () => void
  onOpenFile: (path: string) => void
  onOpenHelper: (id: string, label: string) => void
  onOpenContext: () => void
}) {
  const published = useOverview()
  const currentKey = sessionId ? `${workspace}\n${sessionId}` : ''
  const overview = published && sessionId && published.key === currentKey ? published : undefined
  const [jobs, setJobs] = useState<{ key: string; jobs: BackgroundJob[]; processes: BackgroundProcess[]; at: number }>({ key: '', jobs: [], processes: [], at: Date.now() })
  const [report, setReport] = useState<{ key: string; report: SessionContextReport }>()

  useEffect(() => {
    if (!visible || !sessionId) return
    const key = `${workspace}\n${sessionId}`
    const scope = new AbortController()
    const load = () => {
      if (document.visibilityState !== 'visible') return
      api.jobs(workspace, sessionId, scope.signal).then(
        result => setJobs(current => ({ key, jobs: result.jobs, processes: current.key === key ? current.processes : [], at: Date.now() })),
        () => undefined,
      )
      api.processes(workspace, scope.signal).then(
        result => setJobs(current => ({ key, jobs: current.key === key ? current.jobs : [], processes: result.processes ?? [], at: Date.now() })),
        () => undefined,
      )
      api.context(workspace, sessionId, scope.signal).then(
        next => setReport({ key, report: next }),
        () => undefined,
      )
    }
    const onVisibility = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', onVisibility)
    load()
    const timer = window.setInterval(load, REFRESH_MS)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      scope.abort()
      window.clearInterval(timer)
    }
  }, [visible, workspace, sessionId])

  const background = sessionId && jobs.key === currentKey ? mergeTasks(jobs.jobs, jobs.processes).filter(task => isLive(task) && task.kind !== 'subagent') : []
  const context = report && sessionId && report.key === currentKey ? report.report : undefined
  const empty = !overview || (!overview.plan?.items.length && !overview.made.files.length && !overview.made.outputs.length && !overview.helpers.length && !overview.problems.length)

  return (
    <div className="wb-view overview" aria-label="Overview">
      <div className="overview-scroll">
        {!sessionId || (empty && background.length === 0)
          ? <p className="overview-empty">{sessionId ? 'The plan, what tnega makes, its helpers and anything that goes wrong show here.' : 'Open a task to see its plan, what it made and its helpers.'}</p>
          : (
            <>
              {overview?.plan && overview.plan.items.length > 0 && <PlanSection plan={overview.plan} running={overview.running} />}
              {overview && (overview.made.files.length > 0 || overview.made.outputs.length > 0) && (
                <section className="overview-section" aria-label="Made">
                  <h3 className="overview-head">Made</h3>
                  {overview.made.files.length > 0 && <MadeFiles files={overview.made.files} onOpen={onOpenChanges} />}
                  {overview.made.outputs.map(path => (
                    <button key={path} type="button" className="overview-row" onClick={() => onOpenFile(path)} aria-label={`Open ${fileName(path)}`}>
                      <FileText size={14} className="overview-icon" aria-hidden />
                      <span className="overview-title">{fileName(path)}</span>
                    </button>
                  ))}
                </section>
              )}
              {overview && overview.helpers.length > 0 && (
                <section className="overview-section" aria-label="Helpers">
                  <h3 className="overview-head">Helpers</h3>
                  {overview.helpers.map((helper, index) => (
                    <TwoLine
                      key={`${helper.id ?? helper.label}-${index}`}
                      title={helper.label}
                      detail={helper.detail}
                      signal={helper.status === 'running' || helper.status === 'starting' ? 'working' : helper.status === 'failed' ? 'you' : undefined}
                      {...(helper.id ? { onOpen: () => onOpenHelper(helper.id!, helper.label) } : {})}
                    />
                  ))}
                </section>
              )}
              {background.length > 0 && (
                <section className="overview-section" aria-label="Running in background">
                  <h3 className="overview-head">Running in background</h3>
                  {background.map(task => (
                    <TwoLine key={task.key} title={task.label} mono detail={[...task.urls.slice(0, 1).map(shortUrl), taskMeta(task, jobs.at)].join(' · ')} signal="working" />
                  ))}
                </section>
              )}
              {overview && overview.problems.length > 0 && (
                <section className="overview-section" aria-label="Problems">
                  <h3 className="overview-head">Problems</h3>
                  {overview.problems.map((problem, index) => <TwoLine key={index} title={problem.title} detail={problem.detail} />)}
                </section>
              )}
            </>
          )}
      </div>
      {context && <ContextMeter report={context} onOpen={onOpenContext} />}
    </div>
  )
}

function PlanSection({ plan, running }: { plan: NonNullable<RunOverview['plan']>; running: boolean }) {
  const done = plan.items.filter(item => item.status === 'done').length
  const current = running ? plan.items.find(item => item.status === 'pending')?.id : undefined
  return (
    <section className="overview-section" aria-label="Plan">
      <h3 className="overview-head">Plan · {done} of {plan.items.length}</h3>
      <ol className="overview-plan">
        {plan.items.map(item => {
          const state = item.status === 'done' ? 'done' : item.status === 'failed' ? 'failed' : item.id === current ? 'current' : 'next'
          return (
            <li key={item.id} className={`overview-step is-${state}`} title={item.detail}>
              {state === 'done' ? <Check size={13} className="overview-mark" aria-hidden />
                : state === 'failed' ? <X size={13} className="overview-mark" aria-hidden />
                : <span className="overview-mark overview-dot" aria-hidden />}
              <span className="overview-step-title">{item.title}</span>
              {state === 'failed' && <span className="overview-detail">· failed</span>}
              <span className="visually-hidden">{state === 'done' ? ', done' : state === 'current' ? ', in progress' : state === 'failed' ? ', failed' : ''}</span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

function MadeFiles({ files, onOpen }: { files: RunOverview['made']['files']; onOpen: () => void }) {
  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  const counted = files.some(file => file.additions !== undefined || file.deletions !== undefined)
  const label = files.length === 1 ? '1 file changed' : `${files.length} files changed`
  return (
    <button type="button" className="overview-row" onClick={onOpen} aria-label={`${label}, review changes`}>
      <PenLine size={14} className="overview-icon" aria-hidden />
      <span className="overview-title">{label}</span>
      {counted && <span className="overview-counts"><span className="diff-add">+{additions}</span> <span className="diff-del">−{deletions}</span></span>}
    </button>
  )
}

/** A row of two lines: a name, one grey line under it, and a signal at the right edge. */
function TwoLine({ title, detail, signal, mono = false, onOpen }: { title: string; detail: string; signal?: 'working' | 'you' | undefined; mono?: boolean; onOpen?: () => void }) {
  const body = (
    <>
      <span className="overview-lines">
        <span className={`overview-title${mono ? ' mono' : ''}`}>{title}</span>
        {detail && <span className="overview-detail">{detail}</span>}
      </span>
      {signal && <Signal signal={signal} />}
    </>
  )
  return onOpen
    ? <button type="button" className="overview-row two" onClick={onOpen} aria-label={`Open ${title}${detail ? `: ${detail}` : ''}`}>{body}</button>
    : <div className="overview-row two">{body}</div>
}

/**
 * The context meter (layer 2): how full the window is, coloured by kind, with
 * where compaction starts marked on the bar. Opening it shows the full report.
 */
export function ContextMeter({ report, onOpen }: { report: SessionContextReport; onOpen: () => void }) {
  const { current, window: size, compactAt } = report
  const estimate = METER_KINDS.map(kind => kind.parts.reduce((sum, part) => sum + current.estimate[part], 0))
  const estimated = estimate.reduce((sum, value) => sum + value, 0)
  const scale = estimated > 0 ? current.tokens / estimated : 0
  const percent = size > 0 ? Math.round(current.tokens / size * 100) : 0
  return (
    <button type="button" className="context-meter-panel" onClick={onOpen}
      aria-label={`Context ${percent}% of ${formatTokens(size)}, compacts at ${Math.round(compactAt * 100)}%. Show details`}>
      <span className="meter-head">
        <span>Context</span>
        <span><strong>{percent}%</strong> of {formatTokens(size)}</span>
      </span>
      <span className="meter-bar" aria-hidden>
        {METER_KINDS.map((kind, index) => (
          <span key={kind.key} className={`meter-part meter-${kind.key}`} style={{ width: `${size > 0 ? estimate[index]! * scale / size * 100 : 0}%` }} />
        ))}
        <span className="meter-mark" style={{ left: `${compactAt * 100}%` }} />
      </span>
      <span
        className="meter-mark-label"
        style={compactAt >= 0.8
          ? { marginLeft: 'auto', marginRight: 0, left: 'auto', transform: 'none' }
          : compactAt <= 0.18
            ? { left: `${Math.max(0, compactAt * 100)}%`, transform: 'none' }
            : { left: `${compactAt * 100}%` }}
        aria-hidden
      >
        Compacts here
      </span>
      <span className="meter-legend" aria-hidden>
        {METER_KINDS.map(kind => (
          <span key={kind.key}><span className={`meter-swatch meter-${kind.key}`} />{kind.label}</span>
        ))}
      </span>
    </button>
  )
}
