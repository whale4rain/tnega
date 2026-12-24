import { MessageSquare, Plus, Search } from 'lucide-react'
import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { api } from '../lib/api'
import { folderName } from '../lib/hooks'
import type { SessionSearchHit } from '../lib/types'
import { allWork, type WorkItem } from '../lib/work-items'
import type { WorkspaceLists } from '../lib/work-lists'
import { Dialog } from './Dialog'
import { Signal } from './Signal'

/** Message search starts at this many characters; titles match from the first. */
const SEARCH_MIN = 2
const MAX_TITLES = 8
const MAX_SNIPPETS = 6

interface Result {
  key: string
  group: 'Tasks and threads' | 'In chats' | 'Commands'
  title: string
  where?: string | undefined
  signal?: WorkItem['signal'] | undefined
  run: () => void
}

/**
 * The search window (docs/design/app.md, "Search", ⌘K): tasks and threads by title from every
 * folder and project, then what was said in them, then "New task about …". Arrow keys move,
 * Enter opens, Escape closes.
 */
export function SearchWindow({
  lists,
  onClose,
  onOpen,
  onNewTask,
}: {
  lists: readonly WorkspaceLists[]
  onClose: () => void
  onOpen: (item: WorkItem) => void
  /** Starts a new task with the query as its first words. */
  onNewTask: (text: string) => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const q = query.trim().toLowerCase()
  const items = useMemo(() => allWork(lists), [lists])

  const [hits, setHits] = useState<{ query: string; found: Array<{ path: string; hit: SessionSearchHit }>; failed: boolean }>()
  const paths = lists.map(entry => entry.path).join('\n')
  useEffect(() => {
    if (q.length < SEARCH_MIN) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      let failed = false
      void Promise.all(lists.map(entry => api.searchSessions(entry.path, q, controller.signal)
        .then(result => result.hits.map(hit => ({ path: entry.path, hit })), () => {
          if (!controller.signal.aborted) failed = true
          return []
        })))
        .then(found => { if (!controller.signal.aborted) setHits({ query: q, found: found.flat(), failed }) })
    }, 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [q, paths])

  const results = useMemo<Result[]>(() => {
    if (!q) {
      return [...items].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TITLES).map(item => titleResult(item, onOpen))
    }
    const byTitle = items.filter(item => item.title.toLowerCase().includes(q)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_TITLES)
    const titled = new Set(byTitle.map(item => item.key))
    const said = hits?.query === q
      ? hits.found.flatMap(({ path, hit }) => {
        const item = items.find(each => each.sessionId === hit.id && each.path === path)
        return item && !titled.has(item.key) ? [{ item, snippet: hit.snippet }] : []
      }).slice(0, MAX_SNIPPETS)
      : []
    return [
      ...byTitle.map(item => titleResult(item, onOpen)),
      ...said.map(({ item, snippet }): Result => ({
        key: `said\0${item.key}`,
        group: 'In chats',
        title: `“${snippet}”`,
        where: item.title,
        run: () => onOpen(item),
      })),
      { key: 'new', group: 'Commands', title: `New task about “${query.trim()}”`, run: () => onNewTask(query.trim()) },
    ]
  }, [q, items, hits, query, onOpen, onNewTask])

  const index = Math.min(active, Math.max(0, results.length - 1))
  useEffect(() => {
    document.getElementById(`search-${index}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [index])
  const choose = (result: Result | undefined) => {
    if (!result) return
    onClose()
    result.run()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((index + step + results.length) % Math.max(1, results.length))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      choose(results[index])
    }
  }
  const searching = q.length >= SEARCH_MIN && hits?.query !== q
  const searchFailed = q.length >= SEARCH_MIN && hits?.query === q && hits.failed
  const hasMatches = results.some(result => result.group !== 'Commands')

  return (
    <Dialog title="Search" onClose={onClose} header={false} closeButton={false} className="search-window" width={640}>
      <div className="search-input-row">
        <Search size={16} strokeWidth={1.75} aria-hidden />
        <input
          value={query}
          onChange={event => { setQuery(event.target.value); setActive(0) }}
          onKeyDown={onKeyDown}
          placeholder="Search tasks, threads and chats"
          aria-label="Search tasks, threads and chats"
          role="combobox"
          aria-expanded
          aria-controls="search-results"
          aria-activedescendant={results[index] ? `search-${index}` : undefined}
        />
        <kbd>esc</kbd>
      </div>
      <div className="search-results" id="search-results" role="listbox" aria-label="Results">
        {!q && results.length === 0 && <div className="search-status" role="status">No recent tasks or threads yet.</div>}
        {q && !searching && !hasMatches && !searchFailed && <div className="search-status" role="status">No matching tasks, threads, or chats.</div>}
        {results.map((result, at) => (
          <div key={result.key}>
            {(at === 0 || results[at - 1]?.group !== result.group) && <div className="search-group">{q ? result.group : 'Recent'}</div>}
            <div
              id={`search-${at}`}
              role="option"
              aria-selected={at === index}
              className={`search-result${at === index ? ' on' : ''}`}
              onMouseMove={() => setActive(at)}
              onClick={() => choose(result)}
            >
              {result.group === 'Commands' ? <Plus size={14} aria-hidden /> : result.group === 'In chats' ? <MessageSquare size={14} aria-hidden /> : null}
              <span className="search-title">{result.title}</span>
              {result.where && <span className="search-where">{result.where}</span>}
              {result.signal && <span className="search-note"><Signal signal={result.signal} /></span>}
            </div>
          </div>
        ))}
        {searching && <div className="search-status" role="status">Searching chats…</div>}
        {searchFailed && <div className="search-status" role="status">{hits.found.length > 0 ? 'Couldn’t search some chats.' : 'Couldn’t search chats right now.'}</div>}
      </div>
      <div className="search-foot" aria-hidden>↑↓ move · ↵ open · esc close</div>
    </Dialog>
  )
}

function titleResult(item: WorkItem, onOpen: (item: WorkItem) => void): Result {
  return {
    key: item.key,
    group: 'Tasks and threads',
    title: item.title,
    where: item.project?.name ?? folderName(item.path),
    ...(item.signal !== 'idle' ? { signal: item.signal } : {}),
    run: () => onOpen(item),
  }
}
