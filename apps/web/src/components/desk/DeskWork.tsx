import { ArrowUp, ExternalLink } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { DeskInput, DeskWorkDetail } from '@tnega/client/desk'
import { api, ApiError } from '../../lib/api'
import { confirmDialog } from '../../lib/dialogs'
import type { DeskData } from './DeskApp'
import { DeskLanes } from './DeskRows'
import { askerName, deskHash, lanes, lightOf, originTopic, stageLabel, topicLabel } from './model'

/** Every Work by lane (super-agent design, "Work"), with more finished ones than Today keeps. */
export function DeskWorkList({ data }: { data: DeskData }) {
  const groups = lanes(data.works, 50)
  return (
    <div className="desk-page">
      <div className="desk-head">
        <div>
          <h1 className="desk-title">Work</h1>
          <p className="desk-lede">Everything tnega took on for you: what needs you first, finished work last.</p>
        </div>
      </div>
      {groups.length === 0 && <p className="desk-empty">No work yet.</p>}
      <DeskLanes groups={groups} data={data} />
    </div>
  )
}

const INPUT_WHO: Record<DeskInput['kind'], string> = {
  signal: 'New message',
  note: 'You',
  notice: 'The Desk',
}

/** What a note, a notice or a quoted message says, without the Desk's frame line. */
function inputText(input: DeskInput): string {
  return input.text
    .replace(/^The person who owns this Desk wrote to you:\n/, '')
}

function time(at: number): string {
  return new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/**
 * One Work (super-agent design, "Work item"): what was asked and under what
 * Mandate, what came in and what it reported, its question if it has one,
 * and the Topics it follows beside it.
 */
export function DeskWorkPage({ data, workId }: { data: DeskData; workId: string }) {
  const [detail, setDetail] = useState<DeskWorkDetail | undefined>()
  const [missing, setMissing] = useState(false)
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()

  const load = useCallback(async () => {
    try {
      const result = await api.deskWork(workId)
      setDetail(result.work)
      setMissing(false)
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 404) setMissing(true)
      else setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [workId])

  // Read again with each refresh of the Desk.
  useEffect(() => { void load() }, [load, data.now])

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await run()
      await Promise.all([load(), data.reload()])
      return true
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
      return false
    } finally {
      setBusy(false)
    }
  }

  const send = async () => {
    const text = reply.trim()
    if (!text) return
    if (await act(() => api.deskTellWork(workId, text))) setReply('')
  }

  if (missing) {
    return (
      <div className="desk-page">
        <h1 className="desk-title">This work is gone</h1>
        <p><a className="desk-btn" href={deskHash({ page: 'work' })}>All work</a></p>
      </div>
    )
  }
  if (!detail) return <div className="desk-page"><p className="desk-empty" role="status">Reading this work…</p></div>

  const work = detail.work
  const mandate = work.mandate
  const where = originTopic(detail) ?? detail.topics.find(topic => topic.id === work.origin.topicId)
  const rules = data.snapshot.policy.body.rules
  const ruleNames = mandate.rules.map(id => rules.find(rule => rule.id === id)?.text ?? id)
  const stopped = work.ended?.outcome === 'stopped'
  const ended = Boolean(work.ended)
  const source = data.snapshot.sources.find(entry => entry.id === mandate.askedBy.sourceId)

  return (
    <div className="desk-work">
      <div className="desk-work-main">
        <div className="desk-page">
          <header className="desk-entry" style={{ gap: 12 }}>
            <div className="desk-crumb"><a href={deskHash({ page: 'work' })}>Work</a> / {work.title}</div>
            <div className="desk-work-head">
              <h1>{work.title}</h1>
              <span className="desk-status"><span className={`desk-light ${lightOf(detail)}`} aria-hidden />{stageLabel(detail)}</span>
              {!ended && (
                <button type="button" className="desk-btn quiet" disabled={busy} onClick={() => void (async () => {
                  if (await confirmDialog({ title: 'Stop this work?', message: 'Its thread stops now. You can run it again later.', confirmLabel: 'Stop', danger: true })) await act(() => api.deskStopWork(workId))
                })()}>Stop</button>
              )}
              {(stopped || detail.stage === 'you.failed' || detail.stage === 'you.blocked' || detail.stage === 'you.delivery') && (
                <button type="button" className="desk-btn" disabled={busy} onClick={() => void act(() => api.deskRetryWork(workId))}>Run again</button>
              )}
            </div>
            <div className="desk-card">
              <dl className="desk-dl">
                <dt>Asked by</dt>
                <dd>{askerName(detail)}, on {where?.url ? <a href={where.url} target="_blank" rel="noreferrer">{topicLabel(where)}</a> : topicLabel(where)}{source ? <> in <span className="mono">{source.name}</span></> : null}</dd>
                <dt>Scope</dt><dd>{mandate.scope}</dd>
                <dt>Allowed by</dt>
                <dd>{mandate.strength === 'explicit'
                  ? `${mandate.grantedBy ? 'You took it up after it was set aside' : 'Explicit request, no rule needed'} · rules version ${mandate.policyVersion}`
                  : `${ruleNames.length ? ruleNames.map(name => `“${name}”`).join(', ') : 'A rule'} · rules version ${mandate.policyVersion}`}</dd>
                {work.ended && <><dt>Ended</dt><dd>{stageLabel(detail)} · {time(work.ended.at)}{work.ended.reason ? ` · ${work.ended.reason}` : ''}</dd></>}
              </dl>
            </div>
          </header>

          {detail.origin && (
            <div className="desk-entry">
              <div className="meta">{detail.origin.actor.name ?? detail.origin.actor.id} · {topicLabel(where)} · {time(detail.origin.at)}</div>
              <div className="text desk-quote">{detail.origin.text}</div>
            </div>
          )}
          {work.inputs.filter(input => input.signalId !== work.origin.signalId).map(input => (
            <div key={input.id} className="desk-entry">
              <div className="meta">{INPUT_WHO[input.kind]} · {time(input.at)}{input.readAt ? ' · read' : input.deliveredAt ? ' · delivered' : ''}</div>
              <div className={`text${input.kind === 'signal' ? ' desk-quote' : ''}`}>{inputText(input)}</div>
            </div>
          ))}
          {work.latestReport && (
            <div className="desk-entry">
              <div className="meta">tnega · {time(work.latestReport.at)}</div>
              <div className="text">{work.latestReport.text}</div>
            </div>
          )}
          {work.delivery && (
            <div className="desk-notice err" role="alert"><div className="grow"><strong>Its thread could not be reached</strong><span>{work.delivery.error}</span></div></div>
          )}
          {work.ask && (
            <div className="desk-card desk-ask-card">
              <div style={{ fontWeight: 500 }}>{work.ask.question}</div>
              <div className="meta">Answer below; it goes straight to this work.</div>
            </div>
          )}
          {error && <div className="desk-notice err" role="alert"><div className="grow"><span>{error}</span></div></div>}
        </div>
        {!stopped && (
          <div className="desk-ask">
            <form className="desk-ask-box" onSubmit={event => { event.preventDefault(); void send() }}>
              <label htmlFor="desk-work-reply" className="visually-hidden">{work.ask ? 'Your answer' : 'Reply to this work'}</label>
              <textarea id="desk-work-reply" rows={1} value={reply} placeholder={work.ask ? 'Your answer' : ended ? 'Tell it something to pick it up again' : 'Reply to this work'}
                onChange={event => setReply(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
              <div className="desk-ask-row">
                <span className="hint">{ended ? 'A message starts it again on the same scope' : 'Goes to its thread as your words'}</span>
                <button type="submit" className="desk-btn primary round" aria-label="Send" disabled={!reply.trim() || busy}><ArrowUp size={16} aria-hidden /></button>
              </div>
            </form>
          </div>
        )}
      </div>
      <aside className="desk-aside" aria-label="Follows">
        <div className="desk-h2">Follows</div>
        <div className="meta">New comments on these come straight to this work.</div>
        {detail.topics.map(topic => {
          const follow = detail.follows.find(entry => entry.topicId === topic.id)
          const role = topic.id === work.origin.topicId ? 'where it was asked' : follow?.own ? 'its pull request' : 'for context'
          return (
            <div key={topic.id} className="desk-follow">
              <span>{topic.url
                ? <a href={topic.url} target="_blank" rel="noreferrer">{topicLabel(topic)} <ExternalLink size={12} aria-hidden /></a>
                : topicLabel(topic)}</span>
              <span className="meta">{role}{topic.closed ? ` · ${topic.closed.outcome}` : ''}</span>
              {topic.title && <span className="meta">{topic.title}</span>}
            </div>
          )
        })}
      </aside>
    </div>
  )
}
