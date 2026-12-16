import { Check, ChevronDown, Expand, MessageSquare, Share } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { insertIntoComposer } from '../../lib/browser-live'
import { libraryApi, updatedWhen, type LibraryArtifact } from '../../lib/library-api'
import { Menu, type MenuItem } from '../Menu'
import { ARTIFACT_KIND, artifactKind } from '../project/Artifacts'
import { ArtifactBody, artifactFileName, describePart, isTextArtifact, type BodyView, type PickedPart } from './ArtifactBody'

const REFRESH_MS = 15_000

/** A comment pinned on a part of the artifact, waiting to be sent. */
interface Note extends PickedPart {
  n: number
  text: string
  /** Where the note's left edge goes, kept inside the panel. */
  left: number
}

const NOTE_WIDTH = 260

/** How a sent comment reads to the agent: which artifact, which version, which part. */
export function commentRequest(title: string, version: number, note: { part: string; text: string }): string {
  return `On “${title}” (v${version}), ${note.part}: ${note.text.trim()}`
}

/**
 * An artifact as a side-panel tab (docs/design/app.md, "Artifacts"): the
 * version button with each version's one line, Comment, Export and Open full
 * over the artifact itself. Comment turns clicks into numbered markers with a
 * note; "Send to tnega" puts the note in the composer as the next version's
 * request.
 */
export function ArtifactPanel({ workspace, id, visible, onOpenFull, onLoaded }: {
  workspace: string
  id: string
  visible: boolean
  /** Fill the main area with it; absent where there is no main area to fill. */
  onOpenFull?: (() => void) | undefined
  /** The artifact's current title, to keep the tab's name. */
  onLoaded?: ((artifact: LibraryArtifact) => void) | undefined
}) {
  const [artifact, setArtifact] = useState<LibraryArtifact>()
  const [error, setError] = useState<string>()
  const [shown, setShown] = useState<number>()
  const [view, setView] = useState<BodyView>('page')
  const [commenting, setCommenting] = useState(false)
  const [notes, setNotes] = useState<Note[]>([])
  const [frameScroll, setFrameScroll] = useState(0)
  const [notice, setNotice] = useState<string>()
  const stage = useRef<HTMLDivElement>(null)
  const loaded = useRef(onLoaded)
  useEffect(() => { loaded.current = onLoaded })

  const load = useCallback(() => libraryApi.item(workspace, id).then(next => {
    setArtifact(previous => (previous && previous.updatedAt === next.updatedAt ? previous : next))
    setError(undefined)
    loaded.current?.(next)
  }, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))), [workspace, id])

  useEffect(() => {
    if (!visible) return
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [visible, load])

  // A new version moves the view to it, unless the person chose an older one to look at.
  const newest = artifact?.versions.at(-1)?.version
  const previousNewest = useRef(newest)
  useEffect(() => {
    if (shown === undefined || shown === previousNewest.current) setShown(newest)
    previousNewest.current = newest
  }, [newest, shown])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(undefined), 2400)
    return () => window.clearTimeout(timer)
  }, [notice])

  const addNote = useCallback((pick: PickedPart) => {
    const width = stage.current?.clientWidth ?? NOTE_WIDTH + 24
    const left = Math.max(12, Math.min(pick.x - 20, width - NOTE_WIDTH - 12))
    setNotes(current => [...current, { ...pick, left, n: (current.at(-1)?.n ?? 0) + 1, text: '' }])
  }, [])

  if (error && !artifact) return <div className="wb-view art-view"><p className="pull-error" role="alert">{error}</p></div>
  if (!artifact || shown === undefined) return <div className="wb-view art-view"><div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w75" /></div></div>

  const current = artifact.versions.find(version => version.version === shown) ?? artifact.versions.at(-1)
  if (!current) return null
  const total = artifact.versions.length
  const kind = ARTIFACT_KIND[artifactKind(current.mediaType)].label
  const by = current.by === 'agent' ? 'tnega' : 'you'
  const text = isTextArtifact(current.mediaType)
  const previous = artifact.versions.find(version => version.version === current.version - 1)

  const versionItems: Array<MenuItem | 'separator'> = [
    ...[...artifact.versions].reverse().map(version => ({
      key: `v${version.version}`,
      label: (
        <span className="art-ver">
          <span className="art-ver-head">
            <span className="art-ver-n">v{version.version}</span>
            <span className="art-ver-when">{updatedWhen(version.at)}</span>
            {version.version === current.version && <Check size={13} aria-label="Shown" />}
          </span>
          <span className="art-ver-note">{version.note ?? (version.by === 'user' ? 'Your change' : 'No note')}</span>
        </span>
      ),
      onSelect: () => { setShown(version.version); setView('page') },
    })),
    'separator',
    { key: 'compare', label: 'Compare with previous', disabled: !previous || !text, onSelect: () => setView('changes') },
    {
      key: 'restore',
      label: `Restore v${current.version}`,
      disabled: current.version === newest,
      onSelect: () => {
        void libraryApi.restore(workspace, id, current.version).then(answer => {
          setArtifact(answer.artifact)
          setShown(answer.version.version)
          setNotice(`Restored as v${answer.version.version}`)
        }, (failure: unknown) => setNotice(failure instanceof Error ? failure.message : String(failure)))
      },
    },
  ]

  const fileName = artifactFileName(artifact.title, current.mediaType)
  const exportItems: MenuItem[] = [
    {
      key: 'download',
      label: 'Download',
      hint: fileName,
      onSelect: () => {
        void libraryApi.blob(workspace, id, current.version).then(blob => {
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = fileName
          link.click()
          window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        })
      },
    },
    {
      key: 'copy',
      label: 'Copy',
      hint: text ? 'The source' : 'Not text',
      disabled: !text,
      onSelect: () => {
        void libraryApi.text(workspace, id, current.version)
          .then(source => navigator.clipboard.writeText(source))
          .then(() => setNotice('Copied'), () => setNotice('Could not copy'))
      },
    },
    // The host serves it with a sandbox policy, so a page opened this way runs apart from the app.
    ...(workspace.startsWith('@') ? [] : [{
      key: 'browser',
      label: 'Open in browser',
      onSelect: () => {
        const query = new URLSearchParams({ id, version: String(current.version), workspace })
        window.open(`/api/artifacts/content?${query.toString()}`, '_blank', 'noopener')
      },
    }]),
  ]

  // Outside the page's frame (a doc, a sheet), a click picks the block under it.
  const pickHere = (event: MouseEvent<HTMLDivElement>) => {
    if (!commenting || !stage.current) return
    if (event.target instanceof Element && event.target.closest('.art-note, .art-marker, iframe')) return
    event.preventDefault()
    event.stopPropagation()
    const box = stage.current.getBoundingClientRect()
    addNote({
      x: event.clientX - box.left + stage.current.scrollLeft,
      y: event.clientY - box.top + stage.current.scrollTop,
      part: describePart(event.target instanceof Element ? event.target : null),
      frame: false,
    })
  }

  const send = (note: Note) => {
    if (!note.text.trim()) return
    insertIntoComposer({ context: { label: `Comment ${note.n} on ${artifact.title}`, text: commentRequest(artifact.title, current.version, note) } })
    setNotes(list => list.filter(item => item.n !== note.n))
    setNotice('Added to your message')
  }

  return (
    <div className="wb-view art-view">
      <div className="art-toolbar">
        <Menu
          className="art-version"
          label={`Version ${current.version} of ${total}`}
          trigger={<><span>v{current.version}</span><span className="art-version-of">of {total}</span><ChevronDown size={12} aria-hidden /></>}
          items={versionItems}
        />
        <span className="art-meta">{kind} · {current.version === newest ? `updated ${updatedWhen(current.at)} by ${by}` : `an older version, from ${updatedWhen(current.at)}`}</span>
        <span className="art-toolbar-fill" />
        {view !== 'page' && <button type="button" className="button ghost small" onClick={() => setView('page')}>Back to page</button>}
        <button
          type="button"
          className={`button ghost small art-tool${commenting ? ' is-on' : ''}`}
          aria-pressed={commenting}
          onClick={() => { setCommenting(on => !on); setView('page') }}
        >
          <MessageSquare size={14} aria-hidden />Comment
        </button>
        <Menu className="button ghost small art-tool" label="Export" align="end" trigger={<><Share size={14} aria-hidden />Export</>} items={exportItems} />
        {onOpenFull && (
          <button type="button" className="icon-button small" aria-label="Open full" title="Open full" onClick={onOpenFull}>
            <Expand size={14} />
          </button>
        )}
      </div>
      {commenting && <p className="art-hint">Click a part of the {kind.toLowerCase()} to comment on it.</p>}
      <div ref={stage} className={`art-stage${commenting ? ' is-commenting' : ''}`} onClickCapture={pickHere}>
        <ArtifactBody
          workspace={workspace}
          id={id}
          title={artifact.title}
          mediaType={current.mediaType}
          version={current.version}
          view={view}
          compare={previous?.version}
          commenting={commenting}
          onPick={addNote}
          onFrameScroll={setFrameScroll}
        />
        {view === 'page' && notes.map(note => (
          <NoteMarker
            key={note.n}
            note={note}
            top={note.frame ? note.y - frameScroll : note.y}
            onChange={text => setNotes(list => list.map(item => (item.n === note.n ? { ...item, text } : item)))}
            onSend={() => send(note)}
            onDelete={() => setNotes(list => list.filter(item => item.n !== note.n))}
          />
        ))}
      </div>
      {notice && <p className="art-notice" role="status">{notice}</p>}
    </div>
  )
}

function NoteMarker({ note, top, onChange, onSend, onDelete }: {
  note: Note
  top: number
  onChange: (text: string) => void
  onSend: () => void
  onDelete: () => void
}) {
  return (
    <>
      <span className="art-marker" style={{ left: note.x, top }} aria-hidden>{note.n}</span>
      <div className="art-note" style={{ left: note.left, top: top + 14 }} role="group" aria-label={`Comment ${note.n}`}>
        <div className="art-note-who"><span className="art-note-n" aria-hidden>{note.n}</span><strong>You</strong><span>on {note.part}</span></div>
        <textarea
          className="art-note-text"
          aria-label={`Comment ${note.n} on ${note.part}`}
          placeholder="What should change here?"
          rows={2}
          value={note.text}
          autoFocus
          onChange={event => onChange(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              onSend()
            }
          }}
        />
        <div className="art-note-actions">
          <button type="button" className="button primary small" disabled={!note.text.trim()} onClick={onSend}>Send to tnega</button>
          <button type="button" className="button ghost small" onClick={onDelete}>Delete</button>
        </div>
      </div>
    </>
  )
}
