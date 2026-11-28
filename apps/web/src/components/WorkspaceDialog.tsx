import { ArrowUp, Folder, FolderPlus, FolderSearch } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { api, desktopFolderDialog } from '../lib/api'
import { runsServer, useAccount } from '../lib/account'
import { errorText } from '../lib/hooks'
import { folderChoice, useHost } from '../lib/host'
import type { FolderListing } from '../lib/types'
import { Dialog } from './Dialog'

/**
 * Open a workspace. On this computer that is a folder from the system's own
 * dialog (or a typed path). On a tnega server no dialog can open on the
 * person's screen, and the folder must be on the server anyway, so its
 * folders are browsed here instead, with a way to make a new one.
 */
export function WorkspaceDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (path: string, all: string[]) => void }) {
  const host = useHost()
  const account = useAccount()
  const choice = folderChoice(host, desktopFolderDialog() !== undefined)
  // A member opens folders inside their own; the server keeps that list, not the app's config.
  const member = account !== undefined && !runsServer(account)
  const [path, setPath] = useState('')
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)

  const add = async (value = path) => {
    if (!value.trim()) return
    setBusy(true)
    setError(undefined)
    try {
      if (member) {
        const { workspaces } = await api.workspaces()
        const wanted = withoutTrailingSlash(value.trim())
        if (!workspaces.includes(wanted)) throw new Error('Open your own folder or a folder directly inside it.')
        onAdded(wanted, workspaces)
      } else {
        const result = await api.addWorkspace(value.trim())
        onAdded(result.path, result.workspaces)
      }
      onClose()
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setBusy(false)
    }
  }

  const browse = async () => {
    setError(undefined)
    try {
      const picked = await api.pickFolder()
      if (picked) {
        setPath(picked)
        await add(picked)
      }
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const onServer = host.server
  return (
    <Dialog
      title={onServer ? 'Open a folder on the server' : 'Open a workspace'}
      description={onServer
        ? 'Sessions on this server work in a folder on the server, not on your computer. Pick one, or make a new one.'
        : 'A workspace is a folder the agent works in. Sessions, tool access and sandboxing are all scoped to it.'}
      onClose={onClose}
      width={choice === 'browse' ? 560 : 500}
      footer={
        <>
          {error && <span className="form-error" role="alert">{error}</span>}
          <button type="button" className="button ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="button primary" onClick={() => void add()} disabled={busy || !path.trim()}>Open</button>
        </>
      }
    >
      {choice === 'browse' && <FolderBrowser root={member ? account?.workspace : undefined} maxDepth={member ? 1 : undefined} onSelect={setPath} />}
      <label className="field">
        <span className="field-label">Folder path</span>
        <span className="input-row">
          <input
            value={path}
            onChange={event => setPath(event.target.value)}
            onKeyDown={event => event.key === 'Enter' && void add()}
            placeholder={onServer ? '/srv/tnega/members/you/my-app' : 'D:\\projects\\my-app  or  ~/code/my-app'}
            spellCheck={false}
          />
          {choice === 'dialog' && (
            <button type="button" className="button secondary" aria-label="Browse for a folder" onClick={() => void browse()}>
              <FolderSearch size={14} aria-hidden /> Browse…
            </button>
          )}
        </span>
      </label>
    </Dialog>
  )
}

/**
 * Folders on the host's machine, one level at a time: step into a folder,
 * back up, or make a new one. The folder shown is the one Open uses until
 * the person types another. `root` is as far up as the person may go (a
 * member's own folder); without it, the top of the file system.
 */
export function FolderBrowser({ root, maxDepth, onSelect }: {
  root?: string | undefined
  /**
   * How many folders below `root` can be opened (a member: their folder and the
   * folders directly in it). At that depth there is nothing further to step into.
   */
  maxDepth?: number | undefined
  /** The folder shown, which Open uses. */
  onSelect: (path: string) => void
}) {
  const [listing, setListing] = useState<FolderListing>()
  const [error, setError] = useState<string>()
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')

  const show = useCallback(async (path: string | undefined, signal?: AbortSignal) => {
    setError(undefined)
    try {
      const next = await api.folders(path, signal)
      setListing(next)
      onSelect(next.path)
    } catch (reason) {
      if (!signal?.aborted) setError(errorText(reason))
    }
  }, [onSelect])

  useEffect(() => {
    const controller = new AbortController()
    // Start where sessions start by default: a member's own folder, or the host's scratch folder.
    void (async () => {
      let start = root
      if (!start) {
        try {
          start = (await api.workspaces()).defaultWorkspace
        } catch {
          start = undefined
        }
      }
      await show(start, controller.signal)
    })()
    return () => controller.abort()
  }, [root, show])

  const create = async () => {
    if (!listing || !name.trim()) return
    setError(undefined)
    try {
      const made = await api.createFolder(listing.path, name)
      setNaming(false)
      setName('')
      await show(made.path)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const canGoUp = listing?.parent !== undefined && (root === undefined || listing.path !== root)
  const atLimit = listing !== undefined && root !== undefined && maxDepth !== undefined && depthBelow(root, listing.path) >= maxDepth
  return (
    <div className="folder-browser">
      <div className="folder-browser-bar">
        <button type="button" className="icon-button small" aria-label="Up one folder" title="Up one folder" disabled={!canGoUp} onClick={() => listing?.parent && void show(listing.parent)}>
          <ArrowUp size={14} aria-hidden />
        </button>
        <span className="folder-browser-path" title={listing?.path}>{listing?.path ?? 'Loading…'}</span>
        <button type="button" className="button ghost small" aria-label="New folder" disabled={!listing || atLimit} onClick={() => setNaming(true)}>
          <FolderPlus size={14} aria-hidden /> New folder
        </button>
      </div>
      {naming && (
        <form className="folder-browser-new" onSubmit={event => { event.preventDefault(); void create() }}>
          <input aria-label="New folder name" value={name} onChange={event => setName(event.target.value)} placeholder="my-app" autoFocus spellCheck={false} />
          <button type="button" className="button ghost small" onClick={() => { setNaming(false); setName('') }}>Cancel</button>
          <button type="submit" className="button secondary small" disabled={!name.trim()}>Make folder</button>
        </form>
      )}
      {error && <div className="notice notice-error" role="alert">{error}</div>}
      <ul className="folder-list" aria-label="Folders">
        {atLimit && <li className="folder-empty">Open this folder; the folders inside it are part of it.</li>}
        {!atLimit && listing && listing.folders.length === 0 && <li className="folder-empty">No folders here. Open this one, or make a new folder.</li>}
        {!atLimit && listing?.folders.map(folder => (
          <li key={folder.path}>
            <button
              type="button"
              className="folder-row"
              aria-label={`Open folder ${folder.name}`}
              onClick={() => void show(folder.path)}
            >
              <Folder size={15} aria-hidden />
              <span className="folder-name">{folder.name}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** `/a/b/` reads as `/a/b`; the top of the file system stays as it is. */
export function withoutTrailingSlash(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, '')
  return trimmed || path
}

/** How many folders `path` is below `root`; 0 for `root` itself. Separators of either kind count. */
export function depthBelow(root: string, path: string): number {
  const base = withoutTrailingSlash(root)
  const target = withoutTrailingSlash(path)
  if (target === base) return 0
  const rest = target.startsWith(base) ? target.slice(base.length) : target
  return rest.split(/[\\/]/u).filter(Boolean).length
}
