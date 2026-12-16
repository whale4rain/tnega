import { useEffect, useMemo, useState } from 'react'
import { Check, GitPullRequest } from 'lucide-react'
import { diffRows, pullsApi, type DraftReview, type PullDetail, type PullFile, type PullVerdict } from '../../lib/pulls-api'

/** What the person decided about one of tnega's notes, and their own pending comments. */
interface ReviewState {
  /** Keyed by `path:line:index` of tnega's notes. */
  notes: Record<string, { keep: boolean; drop: boolean; body?: string }>
  mine: Array<{ id: number; path: string; line: number; body: string }>
  viewed: string[]
  verdict: PullVerdict
}

const EMPTY: ReviewState = { notes: {}, mine: [], viewed: [], verdict: 'comment' }

function storageKey(url: string): string {
  return `tnega.review.${url}`
}

function loadState(url: string): ReviewState {
  try {
    const raw = localStorage.getItem(storageKey(url))
    if (!raw) return EMPTY
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return EMPTY
    const notes: unknown = Reflect.get(parsed, 'notes')
    const mine: unknown = Reflect.get(parsed, 'mine')
    const viewed: unknown = Reflect.get(parsed, 'viewed')
    const verdict: unknown = Reflect.get(parsed, 'verdict')
    return {
      notes: notes && typeof notes === 'object' ? Object.fromEntries(Object.entries(notes).flatMap(([key, value]) => {
        if (!value || typeof value !== 'object') return []
        const body: unknown = Reflect.get(value, 'body')
        return [[key, { keep: Reflect.get(value, 'keep') === true, drop: Reflect.get(value, 'drop') === true, ...(typeof body === 'string' ? { body } : {}) }]]
      })) : {},
      mine: Array.isArray(mine) ? mine.flatMap(each => {
        const id: unknown = each && typeof each === 'object' ? Reflect.get(each, 'id') : undefined
        const path: unknown = each && typeof each === 'object' ? Reflect.get(each, 'path') : undefined
        const line: unknown = each && typeof each === 'object' ? Reflect.get(each, 'line') : undefined
        const body: unknown = each && typeof each === 'object' ? Reflect.get(each, 'body') : undefined
        return typeof id === 'number' && typeof path === 'string' && typeof line === 'number' && typeof body === 'string' ? [{ id, path, line, body }] : []
      }) : [],
      viewed: Array.isArray(viewed) ? viewed.filter((each): each is string => typeof each === 'string') : [],
      verdict: verdict === 'approve' || verdict === 'request-changes' ? verdict : 'comment',
    }
  } catch {
    return EMPTY
  }
}

const VERDICTS: Array<{ id: PullVerdict; label: string }> = [
  { id: 'comment', label: 'Comment' },
  { id: 'approve', label: 'Approve' },
  { id: 'request-changes', label: 'Request changes' },
]

/**
 * Reviewing someone else's pull request (docs/design/app.md, "GitHub", board
 * 22): the files with viewed marks and tnega's read, the diff with tnega's draft
 * notes (Keep, Edit, Drop; "draft, not posted") and the person's own pending
 * comments, and a raised bar to pick a verdict and submit. Only Submit review
 * posts anything, as the person.
 */
export function ReviewView({ workspace, detail, draft }: { workspace: string; detail: PullDetail; draft: DraftReview | undefined }) {
  const [files, setFiles] = useState<PullFile[]>()
  const [error, setError] = useState<string>()
  const [state, setState] = useState<ReviewState>(() => loadState(detail.url))
  const [selected, setSelected] = useState<string>()
  const [writing, setWriting] = useState<{ path: string; line: number; body: string; editingId?: number }>()
  const [submitted, setSubmitted] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    pullsApi.files(workspace, detail.url).then(
      answer => { if (live) { setFiles(answer.files); setError(undefined) } },
      failure => { if (live) setError(failure instanceof Error ? failure.message : String(failure)) },
    )
    return () => { live = false }
  }, [workspace, detail.url])

  useEffect(() => {
    try {
      const empty = Object.keys(state.notes).length === 0 && state.mine.length === 0 && state.viewed.length === 0 && state.verdict === 'comment'
      if (empty) localStorage.removeItem(storageKey(detail.url))
      else localStorage.setItem(storageKey(detail.url), JSON.stringify(state))
    } catch {
      // Storage full or off: the review still works for this visit.
    }
  }, [detail.url, state])

  const draftMatches = draft?.url.toLowerCase() === detail.url.toLowerCase()
  const notes = useMemo(() => (draftMatches ? draft.notes : []).map((note, index) => ({ ...note, key: `${note.path}:${note.line}:${index}` })), [draft, draftMatches])
  const current = files?.find(file => file.path === selected) ?? files?.[0]
  const kept = notes.filter(note => state.notes[note.key]?.keep && !state.notes[note.key]?.drop)
  const total = kept.length + state.mine.length

  const update = (change: (previous: ReviewState) => ReviewState) => {
    setSubmitted(false)
    setState(previous => change(previous))
  }
  const decide = (key: string, patch: Partial<ReviewState['notes'][string]>) =>
    update(previous => ({ ...previous, notes: { ...previous.notes, [key]: { ...(previous.notes[key] ?? { keep: false, drop: false }), ...patch } } }))
  const toggleViewed = (path: string) =>
    update(previous => ({ ...previous, viewed: previous.viewed.includes(path) ? previous.viewed.filter(each => each !== path) : [...previous.viewed, path] }))

  const submit = async () => {
    setBusy(true)
    try {
      await pullsApi.review(workspace, detail.url, {
        verdict: state.verdict,
        body: '',
        comments: [
          ...kept.map(note => ({ path: note.path, line: note.line, body: state.notes[note.key]?.body ?? note.body })),
          ...state.mine.map(({ path, line, body }) => ({ path, line, body })),
        ],
      })
      setState(EMPTY)
      localStorage.removeItem(storageKey(detail.url))
      setSubmitted(true)
      setError(undefined)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wb-view pull review" aria-label="Review">
      <header className="review-top">
        <GitPullRequest size={14} className="pull-card-icon" aria-hidden />
        <a className="review-title" href={detail.url} target="_blank" rel="noreferrer">#{detail.number} {detail.title}</a>
        <span className="review-meta">by {detail.author} · {detail.files === 1 ? '1 file' : `${detail.files} files`}</span>
        <span className="review-fill" />
        {files && <span className="review-meta">{state.viewed.filter(path => files.some(file => file.path === path)).length} of {files.length} viewed</span>}
      </header>
      {error && <p className="pull-error" role="alert">{error}</p>}
      <div className="review-body">
        <nav className="review-files" aria-label="Files">
          {files?.map(file => {
            const viewed = state.viewed.includes(file.path)
            return (
              <div key={file.path} className={`review-file${file.path === current?.path ? ' is-current' : ''}`}>
                <button type="button" className="review-viewed" role="checkbox" aria-checked={viewed} aria-label={`Viewed ${file.path}`} onClick={() => toggleViewed(file.path)}>
                  {viewed && <Check size={12} aria-hidden />}
                </button>
                <button type="button" className="review-file-name" onClick={() => setSelected(file.path)} aria-current={file.path === current?.path || undefined} title={file.path}>
                  {file.path.split('/').at(-1)}
                </button>
                <span className="review-file-counts">+{file.additions}{file.deletions ? ` −${file.deletions}` : ''}</span>
              </div>
            )
          })}
          {draftMatches && draft.summary && (
            <section className="review-read" aria-label="tnega’s read">
              <h4 className="pull-head">tnega’s read</h4>
              <p>{draft.summary}</p>
            </section>
          )}
        </nav>
        <div className="review-diff" aria-label={current ? `Diff of ${current.path}` : 'Diff'}>
          {!files && !error && <p className="pull-quiet">Loading the diff…</p>}
          {current && <p className="review-path">{current.path}</p>}
          {current && !current.patch && <p className="pull-quiet">No text diff for this file.</p>}
          {current?.patch && (
            <table className="review-table">
              <tbody>
                {diffRows(current.patch).map((row, index) => {
                  const line = row.new
                  const here = line === undefined ? [] : notes.filter(note => note.path === current.path && note.line === line)
                  const own = line === undefined ? [] : state.mine.filter(comment => comment.path === current.path && comment.line === line)
                  const open = writing && writing.path === current.path && writing.line === line
                  return [
                    <tr key={`r${index}`} className={`review-row is-${row.kind}`}>
                      <td className="review-num">
                        {line !== undefined
                          ? <button type="button" className="review-add" aria-label={`Comment on line ${line}`} onClick={() => setWriting({ path: current.path, line, body: '' })}>{line}</button>
                          : row.kind === 'del' ? row.old : ''}
                      </td>
                      <td className="review-sign" aria-hidden>{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''}</td>
                      <td className="review-code">{row.kind === 'hunk' ? '⋯' : row.text}</td>
                    </tr>,
                    ...here.map(note => {
                      const decision = state.notes[note.key]
                      if (decision?.drop) return null
                      return (
                        <tr key={note.key} className="review-note-row"><td colSpan={3}>
                          <DraftNote
                            body={decision?.body ?? note.body}
                            kept={decision?.keep === true}
                            onKeep={() => decide(note.key, { keep: !decision?.keep })}
                            onEdit={body => decide(note.key, { body, keep: true })}
                            onDrop={() => decide(note.key, { drop: true, keep: false })}
                          />
                        </td></tr>
                      )
                    }),
                    ...own.filter(comment => comment.id !== writing?.editingId).map(comment => (
                      <tr key={`m${comment.id}`} className="review-note-row"><td colSpan={3}>
                        <article className="review-note is-mine" aria-label="Your pending comment">
                          <p className="review-note-head"><strong>You</strong> · pending</p>
                          <p className="review-note-body">{comment.body}</p>
                          <div className="pull-thread-actions">
                            <button type="button" className="button ghost small" onClick={() => setWriting({ path: comment.path, line: comment.line, body: comment.body, editingId: comment.id })}>Edit</button>
                            <button type="button" className="button ghost small" onClick={() => update(previous => ({ ...previous, mine: previous.mine.filter(each => each.id !== comment.id) }))}>Delete</button>
                          </div>
                        </article>
                      </td></tr>
                    )),
                    open ? (
                      <tr key="writing" className="review-note-row"><td colSpan={3}>
                        <form className="review-note is-mine" onSubmit={event => {
                          event.preventDefault()
                          if (!writing?.body.trim()) return
                          const body = writing.body.trim()
                          update(previous => ({
                            ...previous,
                            mine: writing.editingId !== undefined
                              ? previous.mine.map(each => each.id === writing.editingId ? { ...each, body } : each)
                              : [...previous.mine, { id: Date.now(), path: writing.path, line: writing.line, body }],
                          }))
                          setWriting(undefined)
                        }}>
                          <textarea className="pull-reply-input" aria-label={`Comment on line ${line}`} rows={2} autoFocus value={writing.body} onChange={event => setWriting({ ...writing, body: event.target.value })} />
                          <div className="pull-thread-actions">
                            <button type="submit" className="button secondary small" disabled={!writing.body.trim()}>{writing.editingId !== undefined ? 'Save' : 'Add comment'}</button>
                            <button type="button" className="button ghost small" onClick={() => setWriting(undefined)}>Cancel</button>
                          </div>
                        </form>
                      </td></tr>
                    ) : null,
                  ]
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
      <div className="review-bar" aria-label="Your review">
        <span className="review-bar-text">
          <strong>Your review</strong>
          {submitted ? ' · submitted' : ` · ${total === 1 ? '1 comment' : `${total} comments`}${kept.length ? ` (${kept.length} from tnega, kept)` : ''}`}
        </span>
        <div className="review-verdicts" role="radiogroup" aria-label="Verdict">
          {VERDICTS.map(each => (
            <button key={each.id} type="button" role="radio" aria-checked={state.verdict === each.id} className={`pull-filter${state.verdict === each.id ? ' is-on' : ''}`} onClick={() => update(previous => ({ ...previous, verdict: each.id }))}>
              {each.label}
            </button>
          ))}
        </div>
        <button type="button" className="button primary small" disabled={busy || (state.verdict !== 'approve' && total === 0)} onClick={() => void submit()}>Submit review</button>
      </div>
    </div>
  )
}

function DraftNote({ body, kept, onKeep, onEdit, onDrop }: { body: string; kept: boolean; onKeep: () => void; onEdit: (body: string) => void; onDrop: () => void }) {
  const [editing, setEditing] = useState<string>()
  return (
    <article className="review-note" aria-label="tnega suggests">
      <p className="review-note-head"><strong>tnega suggests</strong> · {kept ? 'kept, posts with your review' : 'draft, not posted'}</p>
      {editing === undefined ? (
        <>
          <p className="review-note-body">{body}</p>
          <div className="pull-thread-actions">
            <button type="button" className={`button ${kept ? 'secondary' : 'ghost'} small`} aria-pressed={kept} onClick={onKeep}>Keep</button>
            <button type="button" className="button ghost small" onClick={() => setEditing(body)}>Edit</button>
            <button type="button" className="button ghost small" onClick={onDrop}>Drop</button>
          </div>
        </>
      ) : (
        <form onSubmit={event => { event.preventDefault(); if (editing.trim()) { onEdit(editing.trim()); setEditing(undefined) } }}>
          <textarea className="pull-reply-input" aria-label="Edit note" rows={3} autoFocus value={editing} onChange={event => setEditing(event.target.value)} />
          <div className="pull-thread-actions">
            <button type="submit" className="button secondary small" disabled={!editing.trim()}>Save</button>
            <button type="button" className="button ghost small" onClick={() => setEditing(undefined)}>Cancel</button>
          </div>
        </form>
      )}
    </article>
  )
}
