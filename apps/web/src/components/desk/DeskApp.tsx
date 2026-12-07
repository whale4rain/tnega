import { ArrowLeft, List, Plus, Radio, Shield, Sun, Telescope } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DeskSnapshot, DeskWorkView } from '@tnega/client/desk'
import { api, ApiError } from '../../lib/api'
import { useHost } from '../../lib/host'
import { useTheme } from '../../lib/hooks'
import { deskHash, lanes, laneCounts, lightOf, type DeskPage, type DeskRoute } from './model'
import { ASK_FIELD_ID, DeskToday } from './DeskToday'
import { DeskWorkList, DeskWorkPage } from './DeskWork'
import { DeskForecast } from './DeskForecast'
import { DeskSources } from './DeskSources'
import { DeskRules } from './DeskRules'

/** How often the Desk is read again while the page is open (no event stream yet). */
export const DESK_POLL_MS = 5_000

export interface DeskData {
  snapshot: DeskSnapshot
  works: DeskWorkView[]
  /** Read everything again now, after an action. */
  reload: () => Promise<void>
  go: (route: DeskRoute) => void
  now: number
}

const PAGES: ReadonlyArray<{ page: DeskPage; label: string; icon: ReactNode }> = [
  { page: 'today', label: 'Today', icon: <Sun size={16} aria-hidden /> },
  { page: 'work', label: 'Work', icon: <List size={16} aria-hidden /> },
  { page: 'forecast', label: 'Forecast', icon: <Telescope size={16} aria-hidden /> },
  { page: 'sources', label: 'Sources', icon: <Radio size={16} aria-hidden /> },
  { page: 'rules', label: 'Rules', icon: <Shield size={16} aria-hidden /> },
]

/** The tnega cloud, as the super-agent designs draw it. */
function DeskMark() {
  return (
    <svg viewBox="0 0 28 20" aria-hidden>
      <path d="M8 18a6 6 0 0 1-.6-11.97A7 7 0 0 1 20.6 5.2 5.5 5.5 0 1 1 21.5 18z" />
      <circle cx="11" cy="11.5" r="1.6" />
      <circle cx="17" cy="11.5" r="1.6" />
    </svg>
  )
}

/**
 * The Desk screen (`#desk…`): everything tnega heard and took on for the
 * signed-in person, in the super-agent app's own look. It reads the Desk API
 * every few seconds while open.
 */
export function DeskApp({ route }: { route: DeskRoute }) {
  useTheme()
  const host = useHost()
  const [snapshot, setSnapshot] = useState<DeskSnapshot | undefined>()
  const [works, setWorks] = useState<DeskWorkView[]>([])
  const [error, setError] = useState<string | undefined>()
  const [now, setNow] = useState(() => Date.now())
  const live = useRef(true)

  const reload = useCallback(async () => {
    try {
      const [desk, list] = await Promise.all([api.desk(), api.deskWorks()])
      if (!live.current) return
      setSnapshot(desk)
      setWorks(list.works)
      setNow(Date.now())
      setError(undefined)
    } catch (caught) {
      if (!live.current) return
      setError(caught instanceof ApiError && caught.status === 404 ? 'There is no Desk for this account on this server.' : caught instanceof Error ? caught.message : String(caught))
    }
  }, [])

  useEffect(() => {
    live.current = true
    if (!host.features.desk) return () => { live.current = false }
    void reload()
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload()
    }, DESK_POLL_MS)
    return () => {
      live.current = false
      clearInterval(timer)
    }
  }, [host.features.desk, reload])

  const go = useCallback((next: DeskRoute) => {
    location.hash = deskHash(next)
  }, [])

  const recent = useMemo(() => lanes(works, 3).flatMap(group => group.works).slice(0, 8), [works])
  const needs = laneCounts(works).needs

  if (!host.features.desk) {
    return (
      <div className="desk">
        <main className="desk-main">
          <div className="desk-page">
            <h1 className="desk-title">The Desk is not on here</h1>
            <p className="desk-lede">The Desk runs on a tnega server with <span className="mono">TNEGA_DESK=on</span>, for people signed in to it.</p>
            <p><a className="desk-btn" href="#"><ArrowLeft size={14} aria-hidden />Back to tnega</a></p>
          </div>
        </main>
      </div>
    )
  }

  const data: DeskData | undefined = snapshot ? { snapshot, works, reload, go, now } : undefined
  const page = !data
    ? <div className="desk-page">{error ? <div className="desk-notice err" role="alert"><div className="grow"><strong>Could not read the Desk</strong><span>{error}</span></div><button type="button" className="desk-btn" onClick={() => void reload()}>Try again</button></div> : <p className="desk-empty" role="status">Reading your Desk…</p>}</div>
    : route.page === 'today' ? <DeskToday data={data} />
    : route.page === 'work' ? (route.workId ? <DeskWorkPage key={route.workId} data={data} workId={route.workId} /> : <DeskWorkList data={data} />)
    : route.page === 'forecast' ? <DeskForecast data={data} />
    : route.page === 'sources' ? <DeskSources data={data} />
    : <DeskRules data={data} />

  return (
    <div className="desk">
      <nav className="desk-nav" aria-label="Desk">
        <div className="desk-brand"><DeskMark /><span>tnega</span></div>
        <a className="desk-btn desk-ask-link" href="#desk" aria-label="Ask tnega" onClick={() => setTimeout(() => document.getElementById(ASK_FIELD_ID)?.focus(), 0)}><Plus size={16} aria-hidden />Ask tnega</a>
        {PAGES.map(entry => (
          <a key={entry.page} className="desk-link" href={deskHash({ page: entry.page })} aria-current={route.page === entry.page ? 'page' : undefined}
            aria-label={entry.page === 'today' && needs ? `Today, ${needs} need you` : entry.label}>
            {entry.icon}<span className="grow">{entry.label}</span>
            {entry.page === 'today' && needs > 0 && <span className="count" aria-hidden>{needs}</span>}
          </a>
        ))}
        {recent.length > 0 && <div className="desk-nav-head">Recent work</div>}
        {recent.map(view => (
          <a key={view.work.id} className="desk-link" href={deskHash({ page: 'work', workId: view.work.id })} aria-current={route.workId === view.work.id ? 'page' : undefined}>
            <span className={`desk-light ${lightOf(view)}`} aria-hidden /><span className="grow">{view.work.title}</span>
          </a>
        ))}
        <div className="desk-nav-foot">
          <a className="desk-link" href="#"><ArrowLeft size={16} aria-hidden /><span className="grow">Back to tnega</span></a>
        </div>
      </nav>
      <main className="desk-main" aria-live="off">{page}</main>
      <nav className="desk-tabs" aria-label="Desk pages">
        {PAGES.map(entry => (
          <a key={entry.page} className="desk-tab" href={deskHash({ page: entry.page })} aria-current={route.page === entry.page ? 'page' : undefined}>
            {entry.icon}<span>{entry.label}</span>
          </a>
        ))}
      </nav>
    </div>
  )
}
