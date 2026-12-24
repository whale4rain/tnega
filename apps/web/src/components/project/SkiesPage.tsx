import { useEffect, useMemo, useState } from 'react'
import { projectApi } from '../../lib/project-api'
import { fromSnapshot, type ProjectState } from '../../lib/project-model'
import type { ProjectRecord } from '../../lib/project-types'
import { projectSky, skySummary, type Sky } from '../../lib/sky'
import { EmptyState } from '../EmptyState'
import { Bead } from '../Signal'
import { SkyList } from './Sky'

/** How often each project's state is read again while the page is open. */
const REFRESH_MS = 4000
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent || navigator.platform) ? '⌘' : 'Ctrl+'

/**
 * All skies (`#skies`, docs/design/app.md, "Sky"): every open project's sky at once, so several
 * projects can be watched together. A project's name opens it; a cloud opens its thread.
 */
export function SkiesPage({ workspace, projects, sidebarOpen, onToggleSidebar, onOpenProject }: {
  workspace: string
  projects: readonly ProjectRecord[]
  sidebarOpen: boolean
  onToggleSidebar: () => void
  onOpenProject: (projectId: string, threadId?: string) => void
}) {
  const shown = useMemo(() => projects.filter(project => !project.archived), [projects])
  const ids = shown.map(project => project.id).join('\n')
  const [states, setStates] = useState<Record<string, ProjectState>>({})
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setInterval> | undefined
    const load = () => {
      setNow(Date.now())
      for (const id of ids ? ids.split('\n') : []) {
        projectApi.snapshot(workspace, id).then(
          snapshot => { if (live) setStates(current => ({ ...current, [id]: fromSnapshot(snapshot) })) },
          () => undefined,
        )
      }
    }
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const sync = () => {
      stop()
      if (document.hidden) return
      load()
      timer = setInterval(load, REFRESH_MS)
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      live = false
      stop()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [workspace, ids])

  const skies = shown.flatMap(project => {
    const state = states[project.id]
    return state ? [{ project, sky: projectSky(state, now) }] : []
  })
  const needs = skies.reduce((sum, { sky }) => sum + sky.counts.needs, 0)
  return (
    <main className="conversation skies-page" aria-label="All skies">
      <header className="conv-header">
        <button type="button" className="text-button header-sidebar-toggle" onClick={onToggleSidebar} aria-label="Show sidebar" title={`Show sidebar (${MOD}B)`}
          aria-hidden={sidebarOpen || undefined} tabIndex={sidebarOpen ? -1 : undefined}>
          Sidebar
        </button>
        <div className="conv-title-wrap">
          <div className="conv-title-row">
            <span className="conv-title">Skies</span>
            <span className="conv-subtitle">{shown.length} project{shown.length === 1 ? '' : 's'}</span>
          </div>
        </div>
        {needs > 0 && (
          <span className="title-status signal-you" role="status">
            <Bead />
            {needs} need{needs === 1 ? 's' : ''} you
          </span>
        )}
      </header>
      <div className="skies-scroll">
        {shown.length === 0
          ? <EmptyState>No projects in this folder yet. Start one from the sidebar, and its sky shows here.</EmptyState>
          : (
            <div className="skies-grid">
              {skies.map(({ project, sky }) => <SkyTile key={project.id} name={project.name} sky={sky} onOpen={threadId => onOpenProject(project.id, threadId)} />)}
            </div>
          )}
      </div>
    </main>
  )
}

function SkyTile({ name, sky, onOpen }: { name: string; sky: Sky; onOpen: (threadId?: string) => void }) {
  const summary = skySummary(sky)
  return (
    <section className="skies-tile" aria-label={`${name}: ${summary}`}>
      <div className="skies-tile-head">
        <button type="button" className="skies-tile-name" aria-label={`Open ${name}`} onClick={() => onOpen()}>{name}</button>
        <span className="skies-tile-summary">
          {summary.split(' · ').map((part, index) => (
            <span key={part} className={index === 0 && sky.counts.needs ? 'needs-you' : undefined}>{index > 0 ? ` · ${part}` : part}</span>
          ))}
        </span>
      </div>
      <SkyList sky={{ ...sky, earlier: sky.earlier.slice(0, 3) }} compact onOpenThread={threadId => onOpen(threadId)} label={`${name} sky: ${summary}`} />
    </section>
  )
}
