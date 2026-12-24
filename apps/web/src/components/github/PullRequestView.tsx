import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, X } from 'lucide-react'
import { insertIntoComposer } from '../../lib/browser-live'
import { confirmDialog } from '../../lib/dialogs'
import { useMediaQuery } from '../../lib/panels'
import { duration, pullsApi, type DraftReview, type PullCheck, type PullDetail, type PullThread } from '../../lib/pulls-api'
import { SHEET_QUERY } from '../Menu'
import { Signal } from '../Signal'
import { ReviewView } from './ReviewView'

const REFRESH_MS = 30_000

/**
 * The side panel's Pull request tab (docs/design/app.md, "GitHub"): the task's
 * pull request with its checks, open review comments and a merge box pinned
 * at the foot. "Ask tnega to …" puts a request in the composer for the person
 * to send; merging, closing, replying and resolving happen only on a press.
 */
export function PullRequestView({ workspace, url, visible, draft }: { workspace: string; url: string; visible: boolean; draft?: DraftReview | undefined }) {
  const phone = useMediaQuery(SHEET_QUERY)
  const [detail, setDetail] = useState<PullDetail>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState<string>()

  const loadSeq = useRef(0)

  useEffect(() => {
    setDetail(undefined)
    setError(undefined)
  }, [workspace, url])

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    try {
      const next = await pullsApi.view(workspace, url)
      if (seq !== loadSeq.current) return
      setDetail(next)
      setError(undefined)
    } catch (failure) {
      if (seq === loadSeq.current) setError(failure instanceof Error ? failure.message : String(failure))
    }
  }, [workspace, url])

  useEffect(() => {
    if (!visible) return
    const refreshIfVisible = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', refreshIfVisible)
    refreshIfVisible()
    const timer = window.setInterval(refreshIfVisible, REFRESH_MS)
    return () => {
      document.removeEventListener('visibilitychange', refreshIfVisible)
      window.clearInterval(timer)
    }
  }, [visible, load])

  const act = async (name: string, run: () => Promise<unknown>): Promise<boolean> => {
    setBusy(name)
    try {
      await run()
      await load()
      return true
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
      return false
    } finally {
      setBusy(undefined)
    }
  }

  if (!detail) {
    return (
      <div className="wb-view pull" aria-label="Pull request">
        <div className="pull-scroll">
          {error ? <p className="pull-error" role="alert">{error}</p> : <p className="pull-quiet">Loading the pull request…</p>}
        </div>
      </div>
    )
  }

  const settledEarly = detail.state === 'merged' || detail.state === 'closed'
  // Someone else's pull request opens as a review; tnega's notes wait beside the diff.
  if (!detail.mine && !settledEarly) return <ReviewView key={detail.url} workspace={workspace} detail={detail} draft={draft} />
  if (phone && detail.mine && !settledEarly) {
    return <PhoneMerge detail={detail} busy={busy} error={error} onMerge={method => void act('merge', () => pullsApi.merge(workspace, detail.url, method))} />
  }

  const open = detail.threads.filter(thread => !thread.resolved && thread.comments.length > 0)
  const resolved = detail.threads.length - open.length
  const passed = detail.checks.filter(check => check.status === 'passed').length
  const ask = (text: string) => insertIntoComposer({ text })
  const settled = detail.state === 'merged' || detail.state === 'closed'

  return (
    <div className="wb-view pull" aria-label="Pull request">
      <div className="pull-scroll">
        <header className="pull-header">
          <div className="pull-title-row">
            <h3 className="pull-title">{detail.title}</h3>
            <a className="pull-link" href={detail.url} target="_blank" rel="noreferrer">#{detail.number} on GitHub</a>
          </div>
          <p className="pull-meta">
            <span className={`pull-state is-${detail.state}`}>{STATE_WORD[detail.state]}</span>
            <code className="pull-branch">{detail.head} → {detail.base}</code>
            <span>{detail.files === 1 ? '1 file' : `${detail.files} files`}</span>
            <span className="pull-add">+{detail.additions}</span>
            <span className="pull-del">−{detail.deletions}</span>
          </p>
        </header>
        {error && <p className="pull-error" role="alert">{error}</p>}

        {detail.checks.length > 0 && (
          <section className="pull-section" aria-label="Checks">
            <h4 className="pull-head">Checks · {passed} of {detail.checks.length} passed</h4>
            <ul className="pull-checks">
              {detail.checks.map(check => (
                <CheckRow key={check.name} check={check} onFix={() => ask(`The check “${check.name}” fails on ${detail.url}. Read its log${check.url ? ` (${check.url})` : ''}, fix it and push.`)} />
              ))}
            </ul>
          </section>
        )}

        <section className="pull-section" aria-label="Review">
          <div className="pull-head-row">
            <h4 className="pull-head">Review · {open.length === 0 ? 'no open comments' : open.length === 1 ? '1 open comment' : `${open.length} open comments`}</h4>
          </div>
          {open.map(thread => (
            <ThreadTile
              key={thread.id}
              thread={thread}
              busy={busy === thread.id}
              onAddress={() => ask(`Address ${thread.comments[0]?.author ?? 'the reviewer'}’s comment on ${thread.path ?? 'the pull request'}${thread.line ? `:${thread.line}` : ''} in ${detail.url}: “${thread.comments[0]?.body ?? ''}”. Push the fix and reply on the thread.`)}
              onReply={body => {
                const lastId = thread.comments.at(-1)?.id
                if (!lastId) return Promise.resolve(false)
                return act(thread.id, () => pullsApi.reply(workspace, detail.url, lastId, body))
              }}
              onResolve={() => act(thread.id, () => pullsApi.resolve(workspace, detail.url, thread.id))}
            />
          ))}
          <p className="pull-quiet">{reviewLine(detail, resolved)}</p>
        </section>
      </div>

      {!settled && (
        <div className={`pull-merge${detail.readiness.ready ? ' is-ready' : ''}`} aria-label="Merge">
          <div className="pull-merge-head">
            {detail.readiness.ready
              ? <span className="pull-merge-title">Ready to merge</span>
              : <><Signal signal="you" /><span className="pull-merge-title">Not ready to merge</span></>}
            <span className="pull-merge-why">{detail.autoMerge ? 'Merges when ready' : detail.readiness.reasons.join(' · ')}</span>
          </div>
          <div className="pull-merge-actions">
            <button type="button" className="button primary small" disabled={!detail.readiness.ready || busy !== undefined} onClick={() => void act('merge', () => pullsApi.merge(workspace, detail.url))}>
              Squash and merge
            </button>
            {!detail.readiness.ready && (
              <button
                type="button"
                className="button secondary small"
                aria-pressed={detail.autoMerge}
                disabled={busy !== undefined}
                onClick={() => void act('auto', async () => {
                  await pullsApi.mergeWhenReady(workspace, detail.url, !detail.autoMerge)
                  if (!detail.autoMerge && detail.readiness.reasons.some(reason => /failing|Changes requested/u.test(reason))) {
                    ask(`Get ${detail.url} ready to merge: fix the failing checks and address the open review comments, then push. GitHub merges it once it is green and approved.`)
                  }
                })}
              >
                {detail.autoMerge ? 'Cancel merge when ready' : 'Merge when ready'}
              </button>
            )}
            <span className="pull-merge-fill" />
            <button
              type="button"
              className="button ghost small"
              disabled={busy !== undefined}
              onClick={() => void confirmDialog({
                title: `Close pull request #${detail.number}?`,
                message: 'This closes the pull request on GitHub without merging it. You can reopen it later.',
                confirmLabel: 'Close PR',
                danger: true,
              }).then(confirmed => confirmed ? act('close', () => pullsApi.close(workspace, detail.url)) : undefined)}
            >
              Close PR
            </button>
          </div>
          {!detail.readiness.ready && !detail.autoMerge && (
            <p className="pull-merge-note">“Merge when ready” lets tnega fix the checks and comments; GitHub merges once it is green and approved.</p>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * A pull request on a phone (board 24): what stands between it and a merge as a short checklist,
 * what changed in a sentence, and a raised sheet with the merge choices at the bottom.
 */
function PhoneMerge({ detail, busy, error, onMerge }: { detail: PullDetail; busy: string | undefined; error: string | undefined; onMerge: (method: 'squash' | 'merge') => void }) {
  const failing = detail.checks.filter(check => check.status === 'failed').length
  const running = detail.checks.filter(check => check.status === 'running').length
  const approved = detail.reviews.filter(review => review.state === 'approved').map(review => review.author)
  const changes = detail.reviews.find(review => review.state === 'changes')
  const conflicts = detail.readiness.reasons.includes('Has conflicts')
  const items: Array<{ ok: boolean; text: string }> = [
    detail.checks.length === 0 ? { ok: true, text: 'No checks' }
      : failing ? { ok: false, text: failing === 1 ? '1 check failing' : `${failing} checks failing` }
      : running ? { ok: false, text: running === 1 ? '1 check running' : `${running} checks running` }
      : { ok: true, text: `All ${detail.checks.length} checks passed` },
    changes ? { ok: false, text: `Changes requested by ${changes.author}` }
      : approved.length ? { ok: true, text: `Approved by ${approved.join(', ')}` }
      : { ok: !detail.readiness.reasons.includes('Needs approval'), text: 'No approval yet' },
    conflicts ? { ok: false, text: `Conflicts with ${detail.base}` } : { ok: true, text: `No conflicts with ${detail.base}` },
  ]
  return (
    <div className="wb-view pull pull-phone" aria-label="Pull request">
      <div className="pull-scroll">
        <h3 className="pull-title">{detail.title}</h3>
        <p className="pull-meta">{detail.repo.split('/').at(-1)} · <code className="pull-branch">{detail.head} → {detail.base}</code> · {detail.files === 1 ? '1 file' : `${detail.files} files`}</p>
        <ul className="pull-ready" aria-label="Ready to merge">
          {items.map(item => (
            <li key={item.text} className={item.ok ? 'is-ok' : 'is-not'}>
              {item.ok ? <Check size={14} aria-hidden /> : <X size={14} aria-hidden />}
              <span>{item.text}</span>
            </li>
          ))}
        </ul>
        {detail.summary && (
          <section className="pull-section" aria-label="What changed">
            <h4 className="pull-head">What changed</h4>
            <p className="pull-summary">{detail.summary}</p>
          </section>
        )}
        {error && <p className="pull-error" role="alert">{error}</p>}
      </div>
      <div className="pull-sheet">
        <p className="pull-merge-note">{detail.readiness.ready ? `Squash into one commit on ${detail.base}.` : `Not ready: ${detail.readiness.reasons.join(', ').toLowerCase()}.`}</p>
        <button type="button" className="button primary pull-sheet-main" disabled={!detail.readiness.ready || busy !== undefined} onClick={() => onMerge('squash')}>Squash and merge</button>
        <div className="pull-sheet-row">
          <button type="button" className="button secondary" disabled={!detail.readiness.ready || busy !== undefined} onClick={() => onMerge('merge')}>Merge commit</button>
          <a className="button secondary" href={detail.url} target="_blank" rel="noreferrer">Open on GitHub</a>
        </div>
      </div>
    </div>
  )
}

const STATE_WORD: Record<PullDetail['state'], string> = { open: 'Open', draft: 'Draft', merged: 'Merged', closed: 'Closed' }

function reviewLine(detail: PullDetail, resolved: number): string {
  const parts: string[] = []
  const changes = detail.reviews.find(review => review.state === 'changes')
  const approved = detail.reviews.filter(review => review.state === 'approved').map(review => review.author)
  if (changes) parts.push(`${changes.author} requested changes`)
  if (approved.length) parts.push(`approved by ${approved.join(', ')}`)
  if (detail.requested.length) parts.push(`waiting on ${detail.requested.join(', ')}`)
  if (resolved) parts.push(resolved === 1 ? '1 resolved comment hidden' : `${resolved} resolved comments hidden`)
  return parts.length ? parts.join(' · ') : 'No reviews yet'
}

function CheckRow({ check, onFix }: { check: PullCheck; onFix: () => void }) {
  const failed = check.status === 'failed'
  return (
    <li className={`pull-check is-${check.status}`}>
      <span className="pull-check-mark" aria-hidden>
        {check.status === 'passed' ? <Check size={13} /> : failed ? <X size={13} /> : check.status === 'running' ? <Signal signal="working" /> : null}
      </span>
      <span className="pull-check-name">{check.name}</span>
      <span className="pull-check-meta">
        {failed ? `failed${check.seconds !== undefined ? ` after ${duration(check.seconds)}` : ''}${check.summary ? ` · ${check.summary}` : ''}`
          : check.status === 'running' ? 'running'
          : check.status === 'skipped' ? 'skipped'
          : duration(check.seconds)}
      </span>
      <span className="visually-hidden">, {check.status}</span>
      {failed && (
        <span className="pull-row-actions">
          {check.url && <a className="button ghost small" href={check.url} target="_blank" rel="noreferrer" aria-label={`Log of ${check.name}`}>Log</a>}
          <button type="button" className="button secondary small" onClick={onFix} aria-label={`Ask tnega to fix ${check.name}`}>Ask tnega to fix</button>
        </span>
      )}
    </li>
  )
}

function ThreadTile({ thread, busy, onAddress, onReply, onResolve }: {
  thread: PullThread
  busy: boolean
  onAddress: () => void
  onReply: (body: string) => Promise<boolean>
  onResolve: () => void
}) {
  const [replying, setReplying] = useState(false)
  const [text, setText] = useState('')
  const first = thread.comments[0]
  if (!first) return null
  const where = thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ''}` : undefined
  return (
    <article className="pull-thread" aria-label={`Comment by ${first.author}${where ? ` on ${where}` : ''}`}>
      <p className="pull-thread-head"><strong>{first.author}</strong>{where && <code>{where}</code>}</p>
      {thread.comments.map(comment => (
        <p key={comment.id} className="pull-thread-body">
          {comment !== first && <strong>{comment.author} </strong>}
          {comment.body}
        </p>
      ))}
      {replying ? (
        <form className="pull-reply" onSubmit={event => {
          event.preventDefault()
          if (!text.trim()) return
          void onReply(text.trim()).then(ok => {
            if (ok) { setText(''); setReplying(false) }
          })
        }}>
          <textarea className="pull-reply-input" aria-label="Reply" value={text} onChange={event => setText(event.target.value)} rows={2} autoFocus />
          <div className="pull-thread-actions">
            <button type="submit" className="button secondary small" disabled={busy || !text.trim()}>Reply</button>
            <button type="button" className="button ghost small" onClick={() => setReplying(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="pull-thread-actions">
          <button type="button" className="button secondary small" onClick={onAddress}>Ask tnega to address</button>
          <button type="button" className="button ghost small" onClick={() => setReplying(true)}>Reply</button>
          <button type="button" className="button ghost small" disabled={busy} onClick={onResolve}>Resolve</button>
        </div>
      )}
    </article>
  )
}
