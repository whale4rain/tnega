import { Check, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { DeskForecast as Forecast, DeskPolicy } from '@tnega/client/desk'
import { api, ApiError } from '../../lib/api'
import type { DeskData } from './DeskApp'
import { age, topicLabel } from './model'

type AcceptMode = DeskPolicy['body']['acceptMode']

const MODES: ReadonlyArray<{ mode: AcceptMode; label: string; hint: string }> = [
  { mode: 'off', label: 'Off', hint: 'Only what people you allow ask for. Nothing by rule.' },
  { mode: 'observe', label: 'Watch', hint: 'Rules only record what tnega would have taken on. You review it here.' },
  { mode: 'act', label: 'Act', hint: 'Rules may start work by themselves. Merging stays yours.' },
]

/** Save a new accept mode on top of the current Policy. */
export async function saveAcceptMode(policy: DeskPolicy, mode: AcceptMode): Promise<DeskPolicy> {
  return (await api.deskSavePolicy({ ...policy.body, acceptMode: mode }, policy.version)).policy
}

/**
 * Forecast (super-agent design, "Forecast"): what tnega would have taken on
 * by itself, and how often it was right, per rule. A rule only watches until
 * you let the Desk act.
 */
export function DeskForecast({ data }: { data: DeskData }) {
  const [forecast, setForecast] = useState<Forecast | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState<string | undefined>()
  const policy = data.snapshot.policy

  const load = useCallback(async () => {
    try {
      setForecast(await api.deskForecast())
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    }
  }, [])
  useEffect(() => { void load() }, [load, data.now])

  const run = async (key: string, task: () => Promise<unknown>) => {
    setBusy(key)
    setError(undefined)
    try {
      await task()
      await Promise.all([load(), data.reload()])
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 409
        ? 'The rules changed somewhere else meanwhile. Here they are as they are now; try again.'
        : caught instanceof Error ? caught.message : String(caught))
      await data.reload()
    } finally {
      setBusy(undefined)
    }
  }

  const waiting = forecast?.forecasts.filter(entry => !entry.decision.review) ?? []
  const reviewed = forecast?.forecasts.filter(entry => entry.decision.review) ?? []
  const summaries = new Map((forecast?.summary.rules ?? []).map(row => [row.ruleId, row]))

  return (
    <div className="desk-page">
      <div className="desk-head">
        <div>
          <h1 className="desk-title">Forecast</h1>
          <p className="desk-lede">What tnega would have taken on by itself, and how often it was right. A rule only watches and records until you let the Desk act.</p>
        </div>
        <div className="desk-entry" style={{ alignItems: 'flex-end', flex: 'none', minWidth: 0 }}>
          <span className="meta" id="desk-mode-label">Work by rule</span>
          <div className="desk-seg" role="radiogroup" aria-labelledby="desk-mode-label">
            {MODES.map(entry => (
              <button key={entry.mode} type="button" role="radio" aria-checked={policy.body.acceptMode === entry.mode} title={entry.hint}
                disabled={busy !== undefined} onClick={() => { if (policy.body.acceptMode !== entry.mode) void run('mode', () => saveAcceptMode(policy, entry.mode)) }}>
                {entry.label}
              </button>
            ))}
          </div>
          <span className="meta">{MODES.find(entry => entry.mode === policy.body.acceptMode)?.hint}</span>
        </div>
      </div>
      {error && <div className="desk-notice err" role="alert"><div className="grow"><span>{error}</span></div></div>}

      <section className="desk-lane-group" aria-label="Rules">
        <h2 className="desk-lane">Rules <span className="n">{policy.body.rules.length}</span></h2>
        {policy.body.rules.length === 0 && <p className="desk-empty">No written rules yet. Add one in <a href="#desk/rules">Rules</a>; until then only people you allow can give tnega work.</p>}
        {policy.body.rules.map(rule => {
          const row = summaries.get(rule.id)
          const right = row?.right ?? 0
          const wrong = row?.wrong ?? 0
          const total = row?.forecasts ?? 0
          const cells = Array.from({ length: Math.min(10, Math.max(total, 1)) }, (_, index) => index < right ? 'r' : index < right + wrong ? 'w' : '')
          return (
            <div key={rule.id} className="desk-card desk-rule-card">
              <div className="desk-entry">
                <span style={{ fontWeight: 500 }}>{rule.id}</span>
                <span className="desk-row-line">{rule.text}</span>
              </div>
              <span className={`desk-pill${!rule.enabled ? '' : policy.body.acceptMode === 'act' ? ' ok' : ' warn'}`}>
                {!rule.enabled ? 'Off' : policy.body.acceptMode === 'act' ? 'Acts on its own' : policy.body.acceptMode === 'observe' ? 'Watching' : 'Paused'}
              </span>
              <div className="meta" style={{ gridColumn: '1 / -1' }}>
                {total > 0 && <span className="desk-bar" aria-hidden>{cells.map((cell, index) => <span key={index} className={cell} />)}</span>}
                {total === 0 ? 'Nothing forecast this week' : `${total} this week · ${right} right · ${wrong} wrong${total - right - wrong ? ` · ${total - right - wrong} not reviewed` : ''}`}
              </div>
            </div>
          )
        })}
      </section>

      <section className="desk-lane-group" aria-label="Waiting for your call">
        <h2 className="desk-lane">Waiting for your call <span className="n">{waiting.length}</span></h2>
        {forecast && waiting.length === 0 && <p className="desk-empty">Nothing to review.</p>}
        {waiting.map(entry => {
          const rules = (entry.decision.judgements ?? []).filter(judgement => judgement.applies).map(judgement => judgement.ruleId)
          return (
            <div key={entry.decision.id} className="desk-row">
              <span className="desk-light" aria-hidden />
              <div className="desk-row-body">
                <span className="desk-row-title" style={{ cursor: 'default' }}>Would take on: {entry.decision.would?.title ?? entry.decision.reason}</span>
                {entry.decision.would?.scope && <div className="desk-row-line">{entry.decision.would.scope}</div>}
                <div className="desk-why">
                  {rules.length ? `Rule ${rules.map(id => `“${id}”`).join(', ')} matched` : 'No rule named'}
                  {entry.signal && <> · {entry.signal.actor.name ?? entry.signal.actor.id}</>}
                  {entry.topic && <> on {entry.topic.url ? <a href={entry.topic.url} target="_blank" rel="noreferrer">{topicLabel(entry.topic)}</a> : topicLabel(entry.topic)}</>}
                </div>
                {entry.signal && <div className="desk-quote meta">{entry.signal.text}</div>}
                <div className="desk-actions">
                  <button type="button" className="desk-btn" disabled={busy !== undefined} aria-label={`Right call: ${entry.decision.would?.title ?? 'this forecast'}`}
                    onClick={() => void run(entry.decision.id, () => api.deskReviewForecast(entry.decision.id, true))}><Check size={14} aria-hidden />Right</button>
                  <button type="button" className="desk-btn" disabled={busy !== undefined} aria-label={`Wrong call: ${entry.decision.would?.title ?? 'this forecast'}`}
                    onClick={() => void run(entry.decision.id, () => api.deskReviewForecast(entry.decision.id, false))}><X size={14} aria-hidden />Wrong</button>
                </div>
              </div>
              <span className="desk-row-age">{age(entry.decision.at, data.now)}</span>
            </div>
          )
        })}
      </section>

      {reviewed.length > 0 && (
        <section className="desk-lane-group" aria-label="Reviewed">
          <h2 className="desk-lane">Reviewed <span className="n">{reviewed.length}</span></h2>
          {reviewed.map(entry => (
            <div key={entry.decision.id} className="desk-row">
              <span className={`desk-light ${entry.decision.review?.right ? 'ok' : 'err'}`} aria-hidden />
              <div className="desk-row-body">
                <span className="desk-row-line">{entry.decision.would?.title ?? entry.decision.reason}</span>
                <div className="desk-why">{entry.decision.review?.right ? 'You said right' : 'You said wrong'}{entry.decision.review?.note ? ` · ${entry.decision.review.note}` : ''}</div>
              </div>
              <span className="desk-row-age">{age(entry.decision.at, data.now)}</span>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}
