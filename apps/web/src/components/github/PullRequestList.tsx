import { useCallback, useEffect, useRef, useState } from 'react'
import { GitPullRequest } from 'lucide-react'
import { ApiError } from '../../lib/api'
import { insertIntoComposer } from '../../lib/browser-live'
import { pullLine, pullNeedsYou, pullsApi, type PullListItem } from '../../lib/pulls-api'
import { Signal } from '../Signal'

type Filter = 'you' | 'mine' | 'review' | 'all'

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'you', label: 'Needs you' },
  { id: 'mine', label: 'Mine' },
  { id: 'review', label: 'To review' },
  { id: 'all', label: 'All' },
]

const REFRESH_MS = 120_000

/**
 * Home's "Pull requests" section (docs/design/app.md, "GitHub"): open pull
 * requests you opened or are asked to review, with a rust dot when one waits on
 * you and at most one action per row. Shows nothing when there is no GitHub key
 * or nothing open.
 */
export function PullRequestList({ workspace }: { workspace: string }) {
  const [items, setItems] = useState<PullListItem[]>()
  const [filter, setFilter] = useState<Filter>('you')
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()

  const loadSeq = useRef(0)

  useEffect(() => {
    setItems(undefined)
    setError(undefined)
  }, [workspace])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const next = (await pullsApi.list(workspace)).pulls
      if (seq !== loadSeq.current) return
      setItems(next)
      setError(undefined)
    } catch (failure) {
      if (seq !== loadSeq.current) return
      if (failure instanceof ApiError && failure.status === 412) {
        setItems(undefined)
        setError(undefined)
      } else {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    }
  }, [workspace])

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [load])

  if (!items?.length) return null
  const shown = items.filter(item => filter === 'all' ? true : filter === 'you' ? pullNeedsYou(item) : item.relation === filter)
  const waiting = items.filter(pullNeedsYou).length

  const merge = async (item: PullListItem) => {
    setBusy(item.url)
    try {
      await pullsApi.merge(workspace, item.url)
      setError(undefined)
      await load()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <section className="pull-list" aria-label="Pull requests">
      <div className="pull-list-head">
        <h2 className="pull-list-title">Pull requests · {items.length}</h2>
        <div className="pull-filters" role="radiogroup" aria-label="Show">
          {FILTERS.map(each => (
            <button
              key={each.id}
              type="button"
              role="radio"
              aria-checked={filter === each.id}
              className={`pull-filter${filter === each.id ? ' is-on' : ''}`}
              onClick={() => setFilter(each.id)}
            >
              {each.id === 'you' && waiting ? `${each.label} · ${waiting}` : each.label}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="pull-error" role="alert">{error}</p>}
      {shown.length === 0 && <p className="pull-quiet">Nothing here.</p>}
      <ul className="pull-rows">
        {shown.map(item => {
          const you = pullNeedsYou(item)
          const repo = item.repo.split('/').at(-1) ?? item.repo
          return (
            <li key={item.url} className="pull-row">
              <span className="pull-row-signal">{you ? <Signal signal="you" /> : item.autoMerge ? <Signal signal="working" /> : null}</span>
              <GitPullRequest size={14} className="pull-card-icon" aria-hidden />
              <a className="pull-row-lines" href={item.url} target="_blank" rel="noreferrer">
                <span className="pull-row-title">{item.title} <span className="pull-row-ref">{repo} #{item.number}</span></span>
                <span className="pull-row-line">{pullLine(item)}</span>
              </a>
              <span className="pull-row-actions"><RowAction item={item} busy={busy === item.url} onMerge={() => void merge(item)} /></span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function RowAction({ item, busy, onMerge }: { item: PullListItem; busy: boolean; onMerge: () => void }) {
  if (item.relation === 'review') {
    return <a className="button secondary small" href={`${item.url}/files`} target="_blank" rel="noreferrer" aria-label={`Review ${item.title}`}>Review</a>
  }
  if (item.readiness.ready) {
    return <button type="button" className="button primary small" disabled={busy} onClick={onMerge} aria-label={`Merge ${item.title}`}>Merge</button>
  }
  if (item.autoMerge) return <span className="pull-row-quiet">Merge when ready</span>
  if (item.checks.failed || item.changesRequestedBy) {
    return (
      <button
        type="button"
        className="button secondary small"
        aria-label={`Ask tnega to fix ${item.title}`}
        onClick={() => insertIntoComposer({ text: `Get ${item.url} ready to merge: fix the failing checks and address the open review comments, then push.` })}
      >
        Ask tnega to fix
      </button>
    )
  }
  return null
}
