import { useCallback, useRef, useState, type MouseEvent } from 'react'
import { insertIntoComposer } from '../../lib/browser-live'
import { ArtifactBody, describePart, type BodyView, type PickedPart } from './ArtifactBody'

/** A comment pinned on a part of the artifact, waiting to be sent. */
interface Note extends PickedPart {
  n: number
  text: string
  /** Where the note's left edge goes, kept inside the stage. */
  left: number
}

const NOTE_WIDTH = 260

/** How a sent comment reads to the agent: which artifact, which version, which part. */
export function commentRequest(title: string, version: number, note: { part: string; text: string }): string {
  return `On “${title}” (v${version}), ${note.part}: ${note.text.trim()}`
}

/**
 * The artifact with its comments (docs/design/app.md, "Artifacts"): while
 * `commenting`, a click puts a numbered marker on a part with a raised note;
 * "Send to tnega" hands the note to `onSend` (by default the composer, as a
 * context chip) as the request for the next version.
 */
export function CommentStage({ workspace, id, title, mediaType, version, view, compare, commenting, onSend, onSent }: {
  workspace: string
  id: string
  title: string
  mediaType: string
  version: number
  view: BodyView
  compare?: number | undefined
  commenting: boolean
  /** Where a sent comment goes; the composer when absent. */
  onSend?: ((label: string, request: string) => void) | undefined
  onSent?: (() => void) | undefined
}) {
  const [notes, setNotes] = useState<Note[]>([])
  const [frameScroll, setFrameScroll] = useState(0)
  const stage = useRef<HTMLDivElement>(null)

  const addNote = useCallback((pick: PickedPart) => {
    const width = stage.current?.clientWidth ?? NOTE_WIDTH + 24
    const left = Math.max(12, Math.min(pick.x - 20, width - NOTE_WIDTH - 12))
    setNotes(current => [...current, { ...pick, left, n: (current.at(-1)?.n ?? 0) + 1, text: '' }])
  }, [])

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
    const label = `Comment ${note.n} on ${title}`
    const request = commentRequest(title, version, note)
    if (onSend) onSend(label, request)
    else insertIntoComposer({ context: { label, text: request } })
    setNotes(list => list.filter(item => item.n !== note.n))
    onSent?.()
  }

  return (
    <div ref={stage} className={`art-stage${commenting ? ' is-commenting' : ''}`} onClickCapture={pickHere}>
      <ArtifactBody
        workspace={workspace}
        id={id}
        title={title}
        mediaType={mediaType}
        version={version}
        view={view}
        compare={compare}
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
