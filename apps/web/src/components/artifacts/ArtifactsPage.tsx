import { ChevronDown } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { libraryApi, updatedWhen, type LibraryArtifact } from '../../lib/library-api'
import { Menu } from '../Menu'
import { artifactKind, type ArtifactKind } from '../project/Artifacts'
import { ArtifactThumb } from './ArtifactThumb'
import { kindLabel } from './use-artifact'

type KindFilter = 'all' | 'page' | 'doc' | 'slides' | 'sheet' | 'image'

const FILTERS: ReadonlyArray<{ value: KindFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'page', label: 'Pages' },
  { value: 'doc', label: 'Docs' },
  { value: 'slides', label: 'Slides' },
  { value: 'sheet', label: 'Sheets' },
  { value: 'image', label: 'Images' },
]

/** Sheets and data read the same to a person looking for a table. */
function matches(filter: KindFilter, kind: ArtifactKind): boolean {
  return filter === 'all' || filter === kind || (filter === 'sheet' && kind === 'data')
}

export interface FolderArtifact {
  workspace: string
  artifact: LibraryArtifact
}

/** Every folder's artifacts, newest first; a folder that cannot be read is left out. */
export async function loadAll(workspaces: readonly string[]): Promise<FolderArtifact[]> {
  const lists = await Promise.all(workspaces.map(workspace => libraryApi.list(workspace).then(
    answer => answer.artifacts.map(artifact => ({ workspace, artifact })),
    () => [],
  )))
  return lists.flat().sort((a, b) => b.artifact.updatedAt.localeCompare(a.artifact.updatedAt))
}

/**
 * The sidebar's Artifacts page (docs/design/app.md, "Artifacts", board 27): a
 * grid of filled tiles for everything tasks made, across folders, with the
 * kind as a radio group and a folder menu.
 */
export function ArtifactsPage({ workspaces, folderName, taskTitle, sidebarOpen, onToggleSidebar, onOpen }: {
  workspaces: readonly string[]
  folderName: (workspace: string) => string
  taskTitle?: ((workspace: string, sessionId: string) => string | undefined) | undefined
  sidebarOpen: boolean
  onToggleSidebar: () => void
  onOpen: (workspace: string, id: string, title: string) => void
}) {
  const [items, setItems] = useState<FolderArtifact[]>()
  const [filter, setFilter] = useState<KindFilter>('all')
  const [folder, setFolder] = useState<string>()
  const key = workspaces.join('\n')
  useEffect(() => {
    let live = true
    void loadAll(key ? key.split('\n') : []).then(next => { if (live) setItems(next) })
    return () => { live = false }
  }, [key])

  const shown = useMemo(() => (items ?? []).filter(item => (!folder || item.workspace === folder)
    && matches(filter, artifactKind(item.artifact.versions.at(-1)?.mediaType ?? ''))), [items, filter, folder])
  const folders = useMemo(() => [...new Set((items ?? []).map(item => item.workspace))], [items])

  return (
    <main className="conversation art-page" aria-label="Artifacts">
      <header className="conv-header">
        <button type="button" className="text-button header-sidebar-toggle" onClick={onToggleSidebar} aria-label="Show sidebar" title="Show sidebar (Ctrl+B)"
          aria-hidden={sidebarOpen || undefined} tabIndex={sidebarOpen ? -1 : undefined}>
          Sidebar
        </button>
        <div className="conv-title-wrap"><div className="conv-title-row"><span className="conv-title">Artifacts</span></div></div>
      </header>
      <div className="art-library">
        <div className="art-library-head">
          <h1 className="art-library-title">Artifacts</h1>
          <div className="art-views" role="radiogroup" aria-label="Kind">
            {FILTERS.map(option => (
              <button key={option.value} type="button" role="radio" aria-checked={filter === option.value} className="art-view-option" onClick={() => setFilter(option.value)}>
                {option.label}
              </button>
            ))}
          </div>
          {folders.length > 1 && (
            <Menu
              className="button ghost small art-tool"
              label="Folder"
              align="end"
              trigger={<>{folder ? folderName(folder) : 'All folders'}<ChevronDown size={12} aria-hidden /></>}
              items={[
                { key: 'all', label: 'All folders', onSelect: () => setFolder(undefined) },
                ...folders.map(path => ({ key: path, label: folderName(path), onSelect: () => setFolder(path) })),
              ]}
            />
          )}
        </div>
        {items === undefined
          ? <div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w75" /></div>
          : shown.length === 0
            ? <p className="art-empty">{items.length ? 'Nothing of this kind yet.' : 'Nothing yet. When a task makes a page, a doc or a sheet, it shows here with its versions.'}</p>
            : (
              <ul className="art-grid">
                {shown.map(({ workspace, artifact }) => {
                  const latest = artifact.versions.at(-1)
                  const where = (artifact.sessionId && taskTitle?.(workspace, artifact.sessionId)) || folderName(workspace)
                  const line = [latest ? kindLabel(latest.mediaType) : '', where, updatedWhen(artifact.updatedAt)].filter(Boolean).join(' · ')
                  return (
                    <li key={`${workspace}\n${artifact.id}`}>
                      <button type="button" className="art-tile" onClick={() => onOpen(workspace, artifact.id, artifact.title)} aria-label={`${artifact.title}, ${line}`}>
                        <ArtifactThumb mediaType={latest?.mediaType ?? ''} size="large" />
                        <span className="art-tile-title">{artifact.title}</span>
                        <span className="art-tile-line">{line}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
      </div>
    </main>
  )
}
