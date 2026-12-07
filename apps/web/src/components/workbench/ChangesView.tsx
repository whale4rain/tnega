import { Suspense, lazy, useCallback, useEffect, useState } from 'react'
import { errorText } from '../../lib/hooks'
import { isPhoneViewport } from '../../lib/viewport'
import type { Focus } from '../../lib/workbench'
import { workbenchApi, type ChangedFile, type ChangeStatus, type ChangeSummary, type FileDiff } from '../../lib/workbench-api'
import { EmptyState, Loading } from '../EmptyState'

const DiffEditor = lazy(() => import('./DiffEditor'))

const STATUS: Record<ChangeStatus, { letter: string; label: string }> = {
  modified: { letter: 'M', label: 'Modified' },
  added: { letter: 'A', label: 'Added' },
  untracked: { letter: 'U', label: 'New, untracked' },
  deleted: { letter: 'D', label: 'Deleted' },
  renamed: { letter: 'R', label: 'Renamed' },
}

const POLL_MS = 5000
const PREVIEWABLE = /\.(png|jpe?g|pdf|docx|xlsx|pptx)$/i

/**
 * What changed in the workspace since the last commit — yours and the agent's
 * alike — as a file list beside a diff. It refreshes while visible, so the
 * agent's edits appear as they land.
 */
export function ChangesView({
  workspace,
  visible,
  focus,
  onOpenInFiles,
  onPreview,
  onCount,
}: {
  workspace: string
  visible: boolean
  focus: Focus | undefined
  onOpenInFiles: (path: string) => void
  /** Open a binary file (image, PDF, Office document) as a preview tab. */
  onPreview: (path: string) => void
  onCount?: (count: number) => void
}) {
  const [summary, setSummary] = useState<ChangeSummary>()
  const [error, setError] = useState<string>()
  const [selected, setSelected] = useState<string>()
  const [diff, setDiff] = useState<FileDiff>()
  const [listHidden, setListHidden] = useState(false)
  const [layout, setLayout] = useState<'unified' | 'split'>(() => localStorage.getItem('tnega.diffLayout') === 'split' ? 'split' : 'unified')

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await workbenchApi.changes(workspace, signal)
      setSummary(next)
      setError(undefined)
      onCount?.(next.files.length)
    } catch (reason) {
      if (!signal?.aborted) setError(errorText(reason))
    }
  }, [workspace, onCount])

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    void refresh(controller.signal)
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh(controller.signal) }, POLL_MS)
    return () => { controller.abort(); clearInterval(timer) }
  }, [visible, refresh])

  useEffect(() => {
    if (focus?.tool === 'changes') setSelected(focus.path)
  }, [focus])

  // Keep a selection while there are changes; follow the list when the selected file is committed away.
  const files = summary?.files
  useEffect(() => {
    if (!files?.length) return
    if (!selected || !files.some(file => file.path === selected)) setSelected(files[0]!.path)
  }, [files, selected])

  // Reload the open diff whenever the summary changes (the file may have changed again).
  const current = files?.find(file => file.path === selected)
  const stamp = current ? `${current.path}:${current.status}:${current.additions}:${current.deletions}` : ''
  useEffect(() => {
    if (!selected || !stamp) {
      setDiff(undefined)
      return
    }
    const controller = new AbortController()
    workbenchApi.diff(workspace, selected, controller.signal).then(setDiff, reason => {
      if (!controller.signal.aborted) setError(errorText(reason))
    })
    return () => controller.abort()
  }, [workspace, selected, stamp])

  const changeLayout = (next: 'unified' | 'split') => {
    setLayout(next)
    localStorage.setItem('tnega.diffLayout', next)
  }

  const totals = (files ?? []).reduce((sum, file) => ({ add: sum.add + (file.additions ?? 0), del: sum.del + (file.deletions ?? 0) }), { add: 0, del: 0 })
  return (
    <div className="wb-view">
      <div className="wb-toolbar">
        {files && files.length > 0 && (
          <button
            type="button"
            className="text-button"
            aria-label={listHidden ? 'Show changed files' : 'Hide changed files'}
            aria-pressed={!listHidden}
            onClick={() => setListHidden(hidden => !hidden)}
          >
            Files
          </button>
        )}
        <span className="wb-toolbar-title">
          {summary?.branch && <span className="wb-chip">{summary.branch}</span>}
          {files && (
            <span className="muted small">
              {files.length === 1 ? '1 file' : `${files.length} files`}
              {files.length > 0 && <> · <span className="diff-add">+{totals.add}</span> <span className="diff-del">−{totals.del}</span></>}
            </span>
          )}
        </span>
        <div className="segmented small" role="group" aria-label="Diff layout">
          <button type="button" className={layout === 'unified' ? 'active' : ''} aria-pressed={layout === 'unified'} aria-label="Unified diff" onClick={() => changeLayout('unified')}>Unified</button>
          <button type="button" className={layout === 'split' ? 'active' : ''} aria-pressed={layout === 'split'} aria-label="Split diff (side by side)" onClick={() => changeLayout('split')}>Split</button>
        </div>
        {current && current.status !== 'deleted' && (
          <button type="button" className="text-button" aria-label="Open in Files" onClick={() => onOpenInFiles(current.path)}>Open in Files</button>
        )}
        <button type="button" className="text-button" aria-label="Refresh changes" onClick={() => void refresh()}>Refresh</button>
      </div>
      <div className={`wb-card wb-split${listHidden && files && files.length > 0 ? ' tree-hidden' : ''}`}>
        {error && <div className="notice notice-error wb-notice" role="alert"><span>{error}</span></div>}
        {summary && !summary.git && (
          <EmptyState arrow="left">This folder is not a git repository. Each turn still lists the files it changed in the conversation.</EmptyState>
        )}
        {summary?.git && files?.length === 0 && (
          <EmptyState arrow="left">No changes since the last commit. Edits from you or the agent show up here.</EmptyState>
        )}
        {!summary && !error && <Loading>Reading changes…</Loading>}
        {files && files.length > 0 && (
          <>
            <nav className="wb-list" aria-label="Changed files" hidden={listHidden}>
              {files.map(file => (
                <ChangeRow
                  key={file.path}
                  file={file}
                  selected={file.path === selected}
                  onSelect={() => {
                    setSelected(file.path)
                    if (isPhoneViewport()) setListHidden(true)
                  }}
                />
              ))}
              {summary?.truncated && <p className="muted small wb-list-note">Showing the first {files.length} files.</p>}
            </nav>
            <section className="wb-detail">
              {(!diff || diff.path !== selected) && <Loading>Opening diff…</Loading>}
              {diff && diff.path === selected && diff.reason && (
                <div className="file-preview-status">
                  {diff.reason === 'binary' ? 'Binary file — no text diff.' : 'Too large to diff here.'}
                  {PREVIEWABLE.test(diff.path) && diff.status !== 'deleted' && (
                    <button type="button" className="button ghost small" onClick={() => onPreview(diff.path)}>Open preview</button>
                  )}
                </div>
              )}
              {diff && diff.path === selected && !diff.reason && (
                <Suspense fallback={<Loading>Opening diff…</Loading>}>
                  <DiffEditor key={`${diff.path}:${layout}`} path={diff.path} original={diff.original ?? ''} modified={diff.modified ?? ''} layout={layout} />
                </Suspense>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}

function ChangeRow({ file, selected, onSelect }: { file: ChangedFile; selected: boolean; onSelect: () => void }) {
  const slash = file.path.lastIndexOf('/')
  const name = file.path.slice(slash + 1)
  const dir = slash > 0 ? file.path.slice(0, slash) : ''
  const status = STATUS[file.status]
  return (
    <button type="button" className={`wb-row change-row${selected ? ' selected' : ''}`} onClick={onSelect} title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}>
      <span className={`change-status status-${file.status}`} aria-label={status.label}>{status.letter}</span>
      <span className="change-name">{name}</span>
      <span className="change-dir">{dir}</span>
      {file.binary
        ? <span className="muted small">bin</span>
        : (
          <span className="change-stat">
            {(file.additions ?? 0) > 0 && <span className="diff-add">+{file.additions}</span>}
            {(file.deletions ?? 0) > 0 && <span className="diff-del">−{file.deletions}</span>}
          </span>
        )}
    </button>
  )
}
