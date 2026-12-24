import { useCallback, useEffect, useState } from 'react'
import { errorText } from '../../lib/hooks'
import {
  authorName,
  changeText,
  MEMORY_CORE,
  MEMORY_CORE_LIMIT,
  memoryApi,
  memoryWhen,
  type MemoryChange,
  type MemoryFile,
  type MemoryScopeId,
  type MemoryScopeView,
} from '../../lib/memory-api'
import { Markdown } from '../Markdown'

/** The scopes, in the order the switch shows them (app.md, "Memory"). */
export const MEMORY_SCOPES: ReadonlyArray<{ id: MemoryScopeId; label: string; hint: string }> = [
  { id: 'workspace', label: 'Workspace', hint: 'This folder: what tnega remembers about the work here' },
  { id: 'user', label: 'You', hint: 'You: what tnega remembers about you in every folder' },
]

/** How many "read when needed" files show before "Show all". */
const FIRST_FILES = 5

type Place = { kind: 'list' } | { kind: 'file'; path: string } | { kind: 'history' }

/**
 * Memory in the side panel (boards M3a and M3b): which scope, the always-loaded core with how full
 * it is, the files read when their line matches, and the latest changes with Undo. A file opens in
 * place with its description, who changed it last, and Edit; a file nobody confirmed says so and
 * offers Keep or Undo.
 */
export function MemoryView({ workspace, visible }: { workspace: string; visible: boolean }) {
  const [scope, setScope] = useState<MemoryScopeId>('workspace')
  const [place, setPlace] = useState<Place>({ kind: 'list' })
  const [scopes, setScopes] = useState<MemoryScopeView[] | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [revision, setRevision] = useState(0)
  const changed = useCallback(() => setRevision(value => value + 1), [])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    memoryApi.scopes(workspace).then(result => {
      if (cancelled) return
      setScopes(result.scopes)
      setError(undefined)
    }, reason => { if (!cancelled) setError(errorText(reason)) })
    return () => { cancelled = true }
  }, [workspace, visible, revision])

  const current = scopes?.find(entry => entry.scope === scope)
  const scopeLabel = MEMORY_SCOPES.find(entry => entry.id === scope)?.label ?? ''
  return (
    <div className="wb-view mem-view">
      {place.kind === 'list' ? (
        <div className="mem-head">
          <ScopeSwitch value={scope} onChange={next => { setScope(next); setPlace({ kind: 'list' }) }} />
        </div>
      ) : (
        <nav className="mem-crumb" aria-label="Memory">
          <button type="button" className="text-button" onClick={() => setPlace({ kind: 'list' })}>{scopeLabel} memory</button>
          <span aria-hidden>/</span>
          <span className="mem-crumb-here">{place.kind === 'file' ? place.path : 'History'}</span>
        </nav>
      )}
      <div className="mem-scroll">
        {error && <div className="notice notice-error" role="alert">{error}</div>}
        {place.kind === 'list' && (
          !current
            ? !error && <div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w60" /></div>
            : <MemoryList workspace={workspace} view={current} revision={revision} onOpen={path => setPlace({ kind: 'file', path })} onHistory={() => setPlace({ kind: 'history' })} onChanged={changed} />
        )}
        {place.kind === 'file' && (
          <MemoryFileView key={`${scope}:${place.path}`} workspace={workspace} scope={scope} path={place.path} onChanged={changed} onDeleted={() => { changed(); setPlace({ kind: 'list' }) }} />
        )}
        {place.kind === 'history' && <MemoryHistory workspace={workspace} scope={scope} revision={revision} onChanged={changed} />}
      </div>
    </div>
  )
}

/** Workspace or You, as two words in one row; one is chosen. */
export function ScopeSwitch({ value, onChange }: { value: MemoryScopeId; onChange: (scope: MemoryScopeId) => void }) {
  return (
    <div className="mem-scopes" role="radiogroup" aria-label="Memory scope">
      {MEMORY_SCOPES.map(entry => (
        <button
          key={entry.id}
          type="button"
          role="radio"
          aria-checked={entry.id === value}
          className="mem-scope"
          title={entry.hint}
          onClick={() => onChange(entry.id)}
        >
          {entry.label}
        </button>
      ))}
    </div>
  )
}

function MemoryList({ workspace, view, revision, onOpen, onHistory, onChanged }: {
  workspace: string
  view: MemoryScopeView
  revision: number
  onOpen: (path: string) => void
  onHistory: () => void
  onChanged: () => void
}) {
  const [all, setAll] = useState(false)
  const files = view.files.filter(file => file.path !== MEMORY_CORE)
  const shown = all ? files : files.slice(0, FIRST_FILES)
  const core = view.core.trim()
  return (
    <>
      <section className="mem-section" aria-label="Always loaded">
        <h3 className="mem-label">
          <span>Always loaded</span>
          <span className={`mem-count${core.length > MEMORY_CORE_LIMIT ? ' is-over' : ''}`}>
            {core.length.toLocaleString()} / {MEMORY_CORE_LIMIT.toLocaleString()}
          </span>
        </h3>
        <button type="button" className="mem-core" onClick={() => onOpen(MEMORY_CORE)} aria-label={`Open ${MEMORY_CORE}`}>
          <span className="mem-path">{MEMORY_CORE}</span>
          <span className="mem-core-text">{core || 'Empty. tnega writes the facts it needs in almost every conversation here.'}</span>
        </button>
      </section>
      <section className="mem-section" aria-label="Read when needed">
        <h3 className="mem-label"><span>Read when needed · {files.length}</span></h3>
        {files.length === 0 && <p className="mem-empty">No files yet. tnega adds one per subject as it learns.</p>}
        {shown.map(file => (
          <button key={file.path} type="button" className="mem-row" onClick={() => onOpen(file.path)}
            aria-label={`Open ${file.path}${file.unverified ? ', not checked' : ''}`}>
            <span className="mem-lines">
              <span className="mem-row-title">
                <span className="mem-path">{file.path}</span>
                {file.unverified && <span className="mem-tag">unverified</span>}
              </span>
              <span className="mem-detail">{file.description}</span>
            </span>
            <span className="mem-when">{memoryWhen(file.updated)}</span>
          </button>
        ))}
        {files.length > FIRST_FILES && (
          <button type="button" className="text-button mem-more" onClick={() => setAll(value => !value)}>
            {all ? 'Show fewer' : `${files.length - FIRST_FILES} more · Show all`}
          </button>
        )}
      </section>
      <section className="mem-section" aria-label="Recent changes">
        <h3 className="mem-label"><span>Recent changes</span></h3>
        <MemoryHistory key={`${workspace}:${view.scope}`} workspace={workspace} scope={view.scope} revision={revision} onChanged={onChanged} limit={3} />
        <button type="button" className="text-button mem-more" onClick={onHistory}>All history</button>
      </section>
    </>
  )
}

/**
 * Changes to a scope, newest first, each with Undo while its old text is kept (boards M3a, M3c).
 * Undo puts the file back as it was before that change; later changes stay, and the undo is itself
 * a change you can undo.
 */
export function MemoryHistory({ workspace, scope, path, revision = 0, limit = 50, onChanged }: {
  workspace: string
  scope: MemoryScopeId
  path?: string
  revision?: number
  limit?: number
  onChanged: () => void
}) {
  const [entries, setEntries] = useState<MemoryChange[] | undefined>()
  const [error, setError] = useState<string | undefined>()
  useEffect(() => {
    let cancelled = false
    setEntries(undefined)
    setError(undefined)
    memoryApi.history(workspace, scope, { limit, ...(path ? { path } : {}) }).then(result => {
      if (!cancelled) { setEntries(result.entries); setError(undefined) }
    }, reason => { if (!cancelled) setError(errorText(reason)) })
    return () => { cancelled = true }
  }, [workspace, scope, path, limit, revision])
  const undo = async (change: MemoryChange) => {
    try {
      await memoryApi.restore(workspace, scope, change.path, change.at)
      onChanged()
    } catch (reason) {
      setError(errorText(reason))
    }
  }
  if (error) return <p className="mem-empty" role="alert">{error}</p>
  if (!entries) return null
  if (entries.length === 0) return <p className="mem-empty">No changes yet.</p>
  return (
    <ol className="mem-history">
      {entries.map(change => (
        <li key={`${change.at}:${change.path}`} className="mem-change">
          <span className="mem-lines">
            <span className="mem-row-title">{authorName(change.by)}</span>
            <span className="mem-detail">{changeText(change)}</span>
          </span>
          {change.restorable && <button type="button" className="text-button mem-undo" onClick={() => void undo(change)} aria-label={`Undo: ${authorName(change.by)} ${changeText(change)}`}>Undo</button>}
          <span className="mem-when">{memoryWhen(change.at)}</span>
        </li>
      ))}
    </ol>
  )
}

/**
 * One memory file (board M3b): its description, scope and last change, the text, and Edit. A file
 * a background writer added from a fact nobody stated is marked unverified; Keep vouches for it,
 * Undo takes the last change back.
 */
export function MemoryFileView({ workspace, scope, path, onChanged, onDeleted }: {
  workspace: string
  scope: MemoryScopeId
  path: string
  onChanged: () => void
  onDeleted: () => void
}) {
  const [file, setFile] = useState<MemoryFile | undefined>()
  const [last, setLast] = useState<MemoryChange | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [editing, setEditing] = useState<{ description: string; body: string } | undefined>()
  const [history, setHistory] = useState(false)
  const [revision, setRevision] = useState(0)
  const core = path === MEMORY_CORE

  useEffect(() => {
    let cancelled = false
    Promise.all([memoryApi.file(workspace, scope, path), memoryApi.history(workspace, scope, { path, limit: 1 })]).then(([next, changes]) => {
      if (cancelled) return
      setFile(next)
      setLast(changes.entries[0])
      setError(undefined)
    }, reason => { if (!cancelled) setError(errorText(reason)) })
    return () => { cancelled = true }
  }, [workspace, scope, path, revision])

  const reload = () => { setRevision(value => value + 1); onChanged() }
  const save = async (body: string, description?: string) => {
    try {
      await memoryApi.save(workspace, scope, path, body, core ? undefined : description)
      setEditing(undefined)
      reload()
    } catch (reason) {
      setError(errorText(reason))
    }
  }
  const undoLast = async () => {
    if (!last) return
    try {
      await memoryApi.restore(workspace, scope, path, last.at)
      reload()
    } catch (reason) {
      setError(errorText(reason))
    }
  }
  const remove = async () => {
    try {
      await memoryApi.remove(workspace, scope, path)
      onDeleted()
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  if (error && !file) return <p className="mem-empty" role="alert">{error}</p>
  if (!file) return <div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w60" /></div>
  return (
    <article className="mem-file" aria-label={path}>
      <div className="mem-file-head">
        <h2 className="mem-file-title">{path}</h2>
        {file.unverified && <span className="mem-tag">unverified</span>}
        <span className="mem-file-actions">
          <button type="button" className="text-button" aria-pressed={history} onClick={() => setHistory(value => !value)}>History</button>
          {file.unverified && !editing && <button type="button" className="button small" onClick={() => void save(file.body, file.description)}>Mark as checked</button>}
          {!editing && <button type="button" className="button ghost small" onClick={() => setEditing({ description: file.description, body: file.body })}>Edit</button>}
        </span>
      </div>
      {error && <div className="notice notice-error" role="alert">{error}</div>}
      <dl className="mem-meta">
        {!core && <><dt>Description</dt><dd>{file.description || '—'}</dd></>}
        {core && <><dt>Loaded</dt><dd>Every conversation · {file.body.trim().length.toLocaleString()} of {MEMORY_CORE_LIMIT.toLocaleString()} characters</dd></>}
        <dt>Scope</dt><dd>{MEMORY_SCOPES.find(entry => entry.id === scope)?.label}</dd>
        {last && <><dt>Last change</dt><dd>{authorName(last.by)}, {memoryWhen(last.at)}</dd></>}
      </dl>
      {history && <MemoryHistory workspace={workspace} scope={scope} path={path} revision={revision} onChanged={reload} />}
      {editing ? (
        <form className="mem-edit" onSubmit={event => { event.preventDefault(); void save(editing.body, editing.description) }}>
          {!core && (
            <label className="mem-field">
              <span>Description</span>
              <input value={editing.description} onChange={event => setEditing({ ...editing, description: event.target.value })} placeholder="Read when…" />
            </label>
          )}
          <label className="mem-field">
            <span>Text</span>
            <textarea value={editing.body} rows={14} onChange={event => setEditing({ ...editing, body: event.target.value })} />
          </label>
          <div className="mem-edit-actions">
            {!core && <button type="button" className="text-button mem-delete" onClick={() => void remove()}>Delete file</button>}
            <button type="button" className="button ghost small" onClick={() => setEditing(undefined)}>Cancel</button>
            <button type="submit" className="button small">Save</button>
          </div>
        </form>
      ) : (
        <div className="mem-body">
          {file.body.trim() ? <Markdown text={file.body} /> : <p className="mem-empty">Empty.</p>}
        </div>
      )}
      {file.unverified && !editing && (
        <div className="mem-confirm" role="note">
          <span className="mem-confirm-text">
            {last ? `Last changed by ${authorName(last.by)}. ` : ''}Nobody has confirmed it.
          </span>
          {last?.restorable && <button type="button" className="button ghost small" onClick={() => void undoLast()}>Undo</button>}
          <button type="button" className="button small" onClick={() => void save(file.body, file.description)}>Keep</button>
        </div>
      )}
    </article>
  )
}

/**
 * Settings, Memory (board M3c): every file of a scope with who changed it last, a new file, and the
 * scope's whole history with Undo. A file opens here to read or edit.
 */
export function MemorySettings({ workspace }: { workspace: string }) {
  const [scope, setScope] = useState<MemoryScopeId>('workspace')
  const [scopes, setScopes] = useState<MemoryScopeView[] | undefined>()
  const [open, setOpen] = useState<string | undefined>()
  const [creating, setCreating] = useState<{ path: string; description: string; body: string } | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [revision, setRevision] = useState(0)
  const changed = useCallback(() => setRevision(value => value + 1), [])
  useEffect(() => {
    let cancelled = false
    memoryApi.scopes(workspace).then(result => { if (!cancelled) { setScopes(result.scopes); setError(undefined) } },
      reason => { if (!cancelled) setError(errorText(reason)) })
    return () => { cancelled = true }
  }, [workspace, revision])
  const view = scopes?.find(entry => entry.scope === scope)
  const createPath = creating ? creating.path.trim().replace(/^\/+/, '') : ''
  const create = async () => {
    if (!creating || !createPath) return
    try {
      await memoryApi.save(workspace, scope, createPath.endsWith('.md') ? createPath : `${createPath}.md`, creating.body, creating.description.trim())
      setCreating(undefined)
      changed()
    } catch (reason) {
      setError(errorText(reason))
    }
  }
  return (
    <div className="mem-settings">
      <div className="mem-settings-bar">
        <ScopeSwitch value={scope} onChange={next => { setScope(next); setOpen(undefined) }} />
        {!open && !creating && <button type="button" className="button small" onClick={() => setCreating({ path: '', description: '', body: '' })}>New file</button>}
      </div>
      {error && <div className="notice notice-error" role="alert">{error}</div>}
      {open ? (
        <>
          <button type="button" className="text-button mem-more" onClick={() => setOpen(undefined)}>All files</button>
          <MemoryFileView key={`${scope}:${open}`} workspace={workspace} scope={scope} path={open} onChanged={changed} onDeleted={() => { setOpen(undefined); changed() }} />
        </>
      ) : creating ? (
        <form className="mem-edit" onSubmit={event => { event.preventDefault(); void create() }}>
          <label className="mem-field">
            <span>File</span>
            <input value={creating.path} required placeholder="conventions.md" onChange={event => setCreating({ ...creating, path: event.target.value })} />
          </label>
          <label className="mem-field">
            <span>Description</span>
            <input value={creating.description} required placeholder="Read before running tests or preparing a PR" onChange={event => setCreating({ ...creating, description: event.target.value })} />
          </label>
          <label className="mem-field">
            <span>Text</span>
            <textarea value={creating.body} rows={8} onChange={event => setCreating({ ...creating, body: event.target.value })} />
          </label>
          <div className="mem-edit-actions">
            <button type="button" className="button ghost small" onClick={() => setCreating(undefined)}>Cancel</button>
            <button type="submit" className="button small" disabled={!createPath}>Save</button>
          </div>
        </form>
      ) : (
        <>
          <section className="mem-section" aria-label="Files">
            <h3 className="mem-label"><span>Files</span></h3>
            {view && (
              <>
                <button type="button" className="mem-row" onClick={() => setOpen(MEMORY_CORE)} aria-label={`Open ${MEMORY_CORE}`}>
                  <span className="mem-lines">
                    <span className="mem-row-title"><span className="mem-path">{MEMORY_CORE}</span></span>
                    <span className="mem-detail">Always loaded · {view.core.trim().length.toLocaleString()} of {MEMORY_CORE_LIMIT.toLocaleString()} characters</span>
                  </span>
                </button>
                {view.files.filter(file => file.path !== MEMORY_CORE).map(file => (
                  <button key={file.path} type="button" className="mem-row" onClick={() => setOpen(file.path)} aria-label={`Open ${file.path}`}>
                    <span className="mem-lines">
                      <span className="mem-row-title">
                        <span className="mem-path">{file.path}</span>
                        {file.unverified && <span className="mem-tag">unverified</span>}
                      </span>
                      <span className="mem-detail">{file.description}</span>
                    </span>
                    <span className="mem-when">{memoryWhen(file.updated)}</span>
                  </button>
                ))}
              </>
            )}
          </section>
          <section className="mem-section" aria-label="History">
            <h3 className="mem-label"><span>History</span></h3>
            <MemoryHistory key={`${workspace}:${scope}`} workspace={workspace} scope={scope} revision={revision} onChanged={changed} />
            <p className="mem-empty">Undo restores the file as it was before that change. Later changes stay.</p>
          </section>
        </>
      )}
    </div>
  )
}
