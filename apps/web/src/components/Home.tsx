import { ChevronDown, Folder } from 'lucide-react'
import { folderName } from '../lib/hooks'
import { isRemoteWorkspace, sourceOf, type ServerSource } from '../lib/servers'
import { homeGroups, shortTime, type WorkItem } from '../lib/work-items'
import { Menu } from './Menu'
import { Signal } from './Signal'

/**
 * Where a new task runs (docs/design/app.md, "Home"): the folder, as a word with a menu that lists
 * every folder, opens another, or takes the current one off the list. A folder on a linked server
 * names its server. This replaces the sidebar's folder tree.
 */
export function FolderPicker({
  workspace,
  workspaces,
  defaultWorkspace,
  sources = [],
  onChoose,
  onAdd,
  onRemove,
}: {
  workspace: string
  workspaces: readonly string[]
  defaultWorkspace?: string | undefined
  sources?: readonly ServerSource[]
  onChoose: (path: string) => void
  onAdd: () => void
  onRemove: (path: string) => void
}) {
  const name = (path: string) => {
    const folder = path === defaultWorkspace ? 'No folder' : folderName(path)
    const server = sourceOf(sources, path)
    return server ? `${folder} on ${server.server.label}` : folder
  }
  const removable = workspace !== defaultWorkspace && !isRemoteWorkspace(workspace)
  return (
    <Menu
      label={`Folder: ${name(workspace)}`}
      className="home-chip"
      trigger={<><Folder size={14} strokeWidth={1.75} aria-hidden /><span>{name(workspace)}</span><ChevronDown size={12} aria-hidden /></>}
      items={[
        ...workspaces.map(path => ({ key: path, label: name(path), ...(path === workspace ? { hint: 'In use', disabled: true } : {}), onSelect: () => onChoose(path) })),
        'separator' as const,
        { key: 'add', label: 'Open a folder…', onSelect: onAdd },
        ...(removable ? [{ key: 'remove', label: `Remove ${name(workspace)} from the list`, onSelect: () => onRemove(workspace) }] : []),
      ]}
    />
  )
}

/**
 * Home's lists under the composer (docs/design/app.md, "Home"): what needs you, what is running
 * and what finished today, across every project and kind. Each row is a title, one grey line where
 * there is one, and its signal; a needs-you row opens the task, where the question waits above
 * the composer.
 */
export function HomeLists({ items, onOpen, now = Date.now() }: { items: readonly WorkItem[]; onOpen: (item: WorkItem) => void; now?: number }) {
  const { needsYou, running, doneToday } = homeGroups(items, now)
  const groups = [
    { key: 'you', label: 'Needs you', items: needsYou, attention: true },
    { key: 'running', label: 'Running', items: running, attention: false },
    { key: 'done', label: 'Done today', items: doneToday, attention: false },
  ].filter(group => group.items.length > 0)
  if (groups.length === 0) return null
  return (
    <div className="home-lists">
      {groups.map(group => (
        <section key={group.key} className="home-group" aria-label={group.label}>
          <h2 className={`home-label${group.attention ? ' attention' : ''}`}>{group.label} · {group.items.length}</h2>
          {group.items.map(item => (
            <button key={item.key} type="button" className="home-row" onClick={() => onOpen(item)}
              aria-label={[item.title, item.project?.name, item.detail].filter(Boolean).join(', ')}>
              <span className="home-row-signal">{item.signal === 'idle' ? null : <Signal signal={item.signal} />}</span>
              <span className="home-row-title">{item.title}</span>
              <span className="home-row-detail">{item.detail ?? item.project?.name ?? ''}</span>
              <span className="home-row-time">{shortTime(item.updatedAt, now)}</span>
            </button>
          ))}
        </section>
      ))}
    </div>
  )
}
