import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from './api'
import { projectApi } from './project-api'
import type { ProjectRecord } from './project-types'
import type { SessionSummary } from './types'

/** One folder's sessions and projects. */
export interface WorkspaceLists {
  path: string
  sessions: SessionSummary[]
  projects: ProjectRecord[]
  loading: boolean
}

/** Coming back to the window refreshes the lists at most this often. */
const REFRESH_GAP_MS = 3_000

/**
 * Every folder's sessions and projects, for the one sidebar, Home and search: the current
 * workspace's lists come from the app (they stay live); the others are loaded here, once, and
 * again by `refresh` and when the window comes back. Moving to another workspace keeps the last
 * copy of the one left, so no list blanks while the new one loads.
 */
export function useWorkLists({
  workspaces,
  workspace,
  sessions,
  projects,
  ready,
  onRefreshCurrent,
}: {
  workspaces: readonly string[]
  workspace: string | undefined
  sessions: SessionSummary[]
  projects: ProjectRecord[]
  /** The live lists belong to `workspace` and have loaded. */
  ready: boolean
  /** Reloads the current workspace's live lists. */
  onRefreshCurrent?: (() => void) | undefined
}): { lists: WorkspaceLists[]; refresh: () => void } {
  const [others, setOthers] = useState<Record<string, Omit<WorkspaceLists, 'path'>>>({})

  const load = useCallback((path: string) => {
    setOthers(current => ({ ...current, [path]: { sessions: current[path]?.sessions ?? [], projects: current[path]?.projects ?? [], loading: true } }))
    void Promise.all([
      api.sessions(path).then(result => result.sessions, () => []),
      projectApi.list(path).then(result => result.projects, () => []),
    ]).then(([loadedSessions, loadedProjects]) => {
      setOthers(current => ({ ...current, [path]: { sessions: loadedSessions, projects: loadedProjects, loading: false } }))
    })
  }, [])

  const live = ready && workspace ? { path: workspace, sessions, projects } : undefined
  const [kept, setKept] = useState(live)
  if (live && (kept?.path !== live.path || kept.sessions !== live.sessions || kept.projects !== live.projects)) setKept(live)
  const [shown, setShown] = useState(workspace)
  if (shown !== workspace) {
    setShown(workspace)
    if (kept && kept.path === shown) setOthers(current => ({ ...current, [kept.path]: { sessions: kept.sessions, projects: kept.projects, loading: false } }))
  }

  const pending = workspaces.filter(path => path !== workspace && !others[path])
  useEffect(() => {
    for (const path of pending) load(path)
  }, [pending.join('\n'), load])

  const lastRefresh = useRef(0)
  const refreshRef = useRef<() => void>(() => {})
  refreshRef.current = () => {
    lastRefresh.current = Date.now()
    onRefreshCurrent?.()
    for (const path of workspaces) if (path !== workspace && others[path] && !others[path].loading) load(path)
  }
  const refresh = useCallback(() => refreshRef.current(), [])
  useEffect(() => {
    lastRefresh.current = Date.now()
    const onBack = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastRefresh.current < REFRESH_GAP_MS) return
      refreshRef.current()
    }
    window.addEventListener('focus', onBack)
    document.addEventListener('visibilitychange', onBack)
    return () => {
      window.removeEventListener('focus', onBack)
      document.removeEventListener('visibilitychange', onBack)
    }
  }, [])

  const lists = useMemo(() => workspaces.map(path => path === workspace && live
    ? { path, sessions, projects, loading: false }
    : { path, ...(others[path] ?? { sessions: [], projects: [], loading: path === workspace }) }), [workspaces, workspace, live, sessions, projects, others])
  return { lists, refresh }
}
