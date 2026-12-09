import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { folderName, relativeTime } from '../lib/hooks'
import { projectApi } from '../lib/project-api'
import { projectLight } from '../lib/project-model'
import type { ProjectRecord } from '../lib/project-types'
import { StatusWord, TONE_STATUS } from './StatusWord'

interface Listed {
  path: string
  project: ProjectRecord
}

/**
 * The Projects page (plain.md, "The frame"), reached from the sidebar's Projects row: a heading
 * with New project, a search field, then every project from every folder, newest first. A row
 * is the project's name in ink, its goal under it in grey, and at the end what needs a look as a
 * status word, else when it last changed. Archived projects wait behind their own word.
 */
export function ProjectsPage({
  workspaces,
  workspace,
  projects,
  onOpen,
  onNewProject,
  header,
}: {
  workspaces: readonly string[]
  /** The folder the app is in; its projects come live from the app. */
  workspace: string | undefined
  projects: readonly ProjectRecord[]
  onOpen: (path: string, id: string) => void
  onNewProject: () => void
  /** The page's top row: the sidebar toggle and the title bar actions. */
  header?: ReactNode
}) {
  const [others, setOthers] = useState<Record<string, ProjectRecord[]>>({})
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const key = workspaces.join('\n')
  useEffect(() => {
    let alive = true
    for (const path of workspaces) {
      if (path === workspace) continue
      void projectApi.list(path).then(result => { if (alive) setOthers(current => ({ ...current, [path]: result.projects })) }, () => undefined)
    }
    return () => { alive = false }
  }, [key, workspace])

  const all = useMemo<Listed[]>(() => workspaces
    .flatMap(path => (path === workspace ? projects : others[path] ?? []).map(project => ({ path, project })))
    .sort((a, b) => b.project.updatedAt - a.project.updatedAt), [workspaces, workspace, projects, others])
  const q = query.trim().toLowerCase()
  const matches = all.filter(({ project }) => !q || project.name.toLowerCase().includes(q) || (project.goal ?? '').toLowerCase().includes(q))
  const archived = matches.filter(({ project }) => project.archived)
  const shown = showArchived || q ? matches : matches.filter(({ project }) => !project.archived)
  const several = new Set(all.map(item => item.path)).size > 1

  return (
    <main className="conversation projects-page">
      <header className="conv-header">{header}</header>
      <div className="conv-scroll">
        <div className="conv-column projects-column">
          <div className="projects-head">
            <h1>Projects</h1>
            <button type="button" className="button primary" onClick={onNewProject}>New project</button>
          </div>
          <p className="projects-intro">Describe an outcome once. A coordinator splits it into threads that share memory and a library, and reports back in one conversation.</p>
          {all.length > 0 && (
            <input
              className="field-input projects-search"
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder="Search projects"
              aria-label="Search projects"
            />
          )}
          <ul className="projects-list" aria-label="Projects">
            {shown.map(({ path, project }) => {
              const light = projectLight(project.threads)
              return (
                <li key={`${path}\0${project.id}`}>
                  <button
                    type="button"
                    className={`projects-row${project.archived ? ' archived' : ''}`}
                    onClick={() => onOpen(path, project.id)}
                    aria-label={[project.name, light ? light.label : undefined].filter(Boolean).join(', ')}
                    title={`${folderName(path)} · ${relativeTime(project.updatedAt)}`}
                  >
                    <span className="projects-row-text">
                      <span className="projects-row-name">{project.name}</span>
                      {project.goal && <span className="projects-row-goal">{project.goal}</span>}
                    </span>
                    {light
                      ? <StatusWord kind={TONE_STATUS[light.tone]} title={light.label} />
                      : <span className="projects-row-meta">{several ? `${folderName(path)} · ` : ''}{relativeTime(project.updatedAt)}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
          {all.length === 0 && <p className="projects-empty">No projects yet. Start one with New project.</p>}
          {all.length > 0 && shown.length === 0 && <p className="projects-empty">Nothing matches “{query.trim()}”.</p>}
          {!q && archived.length > 0 && (
            <button type="button" className="text-button projects-archived" onClick={() => setShowArchived(show => !show)}>
              {showArchived ? 'Hide archived' : `${archived.length} archived`}
            </button>
          )}
        </div>
      </div>
    </main>
  )
}
