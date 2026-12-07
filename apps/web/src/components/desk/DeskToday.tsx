import { ArrowUp, ChevronRight, Telescope } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { projectApi } from '../../lib/project-api'
import type { DeskData } from './DeskApp'
import { DeskLanes } from './DeskRows'
import { deskHash, greeting, laneCounts, lanes, todaySummary } from './model'

export const ASK_FIELD_ID = 'desk-ask'

function waitingLine(waiting: number): string {
  return waiting === 1 ? '1 thing it would have taken on waits for your call in Forecast' : `${waiting} things it would have taken on wait for your call in Forecast`
}

/** Opens the Desk's own conversation in the main app, where the coordinator answers. */
export function openDeskConversation(workspace: string, deskId: string): void {
  try {
    localStorage.setItem('tnega.workspace', workspace)
    localStorage.setItem('tnega.mode', 'projects')
  } catch { /* storage is optional: the link still opens the project */ }
  location.hash = `#p/${deskId}`
}

/**
 * Today (super-agent design, "Today"): everything that needs you, nothing
 * that doesn't. A greeting, one line on what waits and runs, the lanes, a
 * pointer to the Forecast, and the box to ask tnega for something new.
 */
export function DeskToday({ data }: { data: DeskData }) {
  const counts = laneCounts(data.works)
  const groups = lanes(data.works, 3)
  const [forecasts, setForecasts] = useState<{ waiting: number } | undefined>()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [sent, setSent] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const { desk } = data.snapshot

  // How many forecasts wait for a right or wrong, read again with each refresh.
  useEffect(() => {
    let live = true
    api.deskForecast().then(
      result => { if (live) setForecasts({ waiting: result.forecasts.filter(entry => !entry.decision.review).length }) },
      () => { if (live) setForecasts(undefined) },
    )
    return () => { live = false }
  }, [data.now])

  const send = async () => {
    const message = text.trim()
    if (!message || sending) return
    setSending(true)
    setError(undefined)
    try {
      await projectApi.send(desk.workspace, desk.id, message)
      setText('')
      setSent(message)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setSending(false)
    }
  }

  return (
    <>
      <div className="desk-page">
        <div className="desk-entry" style={{ gap: 8 }}>
          <h1 className="desk-greeting">{greeting(new Date(data.now).getHours())}</h1>
          <p style={{ fontSize: 16 }}>{todaySummary(counts)}</p>
          <p className="meta">{data.snapshot.sources.length === 0
            ? <>tnega hears nothing yet. <a href={deskHash({ page: 'sources' })}>Add a source</a> to start.</>
            : `Listening on ${data.snapshot.sources.filter(source => source.enabled).length} of ${data.snapshot.sources.length} ${data.snapshot.sources.length === 1 ? 'source' : 'sources'} · rules version ${data.snapshot.policy.version}`}</p>
        </div>
        {groups.length === 0 && <p className="desk-empty">No work yet. When someone you allow mentions tnega, or you ask below, it shows up here.</p>}
        <DeskLanes groups={groups} data={data} />
        {forecasts && forecasts.waiting > 0 && (
          <a className="desk-more" href={deskHash({ page: 'forecast' })} aria-label={waitingLine(forecasts.waiting)}>
            <Telescope size={14} aria-hidden />
            {waitingLine(forecasts.waiting)}
            <ChevronRight size={14} aria-hidden />
          </a>
        )}
      </div>
      <div className="desk-ask">
        {sent && (
          <div className="desk-notice ok" role="status" style={{ marginBottom: 10 }}>
            <div className="grow"><span>Sent to your Desk. tnega answers in the Desk's conversation, and new work shows up here.</span></div>
            <button type="button" className="desk-btn small" onClick={() => openDeskConversation(desk.workspace, desk.id)}>Open the conversation</button>
          </div>
        )}
        {error && <div className="desk-notice err" role="alert" style={{ marginBottom: 10 }}><div className="grow"><span>{error}</span></div></div>}
        <form className="desk-ask-box" onSubmit={event => { event.preventDefault(); void send() }}>
          <label htmlFor={ASK_FIELD_ID} className="visually-hidden">Ask tnega</label>
          <textarea id={ASK_FIELD_ID} rows={1} value={text} placeholder="Ask tnega anything, or paste a link to an issue"
            onChange={event => setText(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send() } }} />
          <div className="desk-ask-row">
            <span className="hint">Starts new work, or continues one you name</span>
            <button type="submit" className="desk-btn primary round" aria-label="Send" disabled={!text.trim() || sending}><ArrowUp size={16} aria-hidden /></button>
          </div>
        </form>
      </div>
    </>
  )
}
