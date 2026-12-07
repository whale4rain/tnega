import { GitPullRequest } from 'lucide-react'
import { useState } from 'react'
import type { DeskWorkView } from '@tnega/client/desk'
import { deskWorkTouched } from '@tnega/client/desk'
import { api } from '../../lib/api'
import type { DeskData } from './DeskApp'
import { age, deskHash, LANE_TITLE, lightOf, ownPullRequests, rowLine, stageLabel, topicLabel, whyLine, type DeskLaneGroup } from './model'

/**
 * One Work as a row (super-agent design, "Work row"): light, title, one line
 * of progress or the question, where it came from and why it may run, age.
 * Nothing else, except the one action that fits its stage.
 */
export function DeskWorkRow({ view, data }: { view: DeskWorkView; data: DeskData }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const open = () => data.go({ page: 'work', workId: view.work.id })
  const act = async (run: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await run()
      await data.reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }
  const pulls = view.stage === 'you.review' || view.stage === 'ended' ? ownPullRequests(view) : []
  const light = lightOf(view)
  return (
    <div className="desk-row">
      <span className={`desk-light ${light}`} role="img" aria-label={stageLabel(view)} />
      <div className="desk-row-body">
        <a className="desk-row-title" href={deskHash({ page: 'work', workId: view.work.id })}>{view.work.title}</a>
        <div className="desk-row-line clamp" title={rowLine(view)}>{rowLine(view)}</div>
        {pulls.map(pull => (
          <div key={pull.id} className="desk-git">
            <GitPullRequest size={16} aria-hidden />
            <span style={{ fontWeight: 500 }}>{topicLabel(pull).replace(/^pull request/, 'Pull request')}</span>
            {pull.closed
              ? <span className={`desk-pill${pull.closed.outcome === 'merged' ? ' ok' : ''}`}>{pull.closed.outcome === 'merged' ? 'Merged' : 'Closed'}</span>
              : <span className="desk-pill ok">Opened</span>}
            {pull.url && <a className="desk-btn quiet small" href={pull.url} target="_blank" rel="noreferrer" aria-label={`Open ${topicLabel(pull)} on GitHub`}>Open</a>}
          </div>
        ))}
        <div className="desk-why">{whyLine(view, data.snapshot.policy.body.rules)}</div>
        {view.stage === 'you.answer' && (
          <div className="desk-actions"><button type="button" className="desk-btn primary" onClick={open}>Answer</button></div>
        )}
        {(view.stage === 'you.failed' || view.stage === 'you.blocked' || view.stage === 'you.delivery') && (
          <div className="desk-actions">
            <button type="button" className="desk-btn" onClick={open}>Open</button>
            <button type="button" className="desk-btn quiet" disabled={busy} onClick={() => void act(() => api.deskRetryWork(view.work.id))}>Run again</button>
          </div>
        )}
        {error && <div className="desk-why" role="alert">{error}</div>}
      </div>
      <span className="desk-row-age">{age(deskWorkTouched(view), data.now)}</span>
    </div>
  )
}

export function DeskLanes({ groups, data }: { groups: readonly DeskLaneGroup[]; data: DeskData }) {
  return (
    <>
      {groups.map(group => (
        <section key={group.lane} className="desk-lane-group" aria-label={LANE_TITLE[group.lane]}>
          <h2 className="desk-lane">
            <span className={`desk-light ${group.lane === 'needs' ? 'warn' : group.lane === 'working' ? 'work' : group.lane === 'ready' ? 'ok' : 'idle'}`} style={{ boxShadow: 'none' }} aria-hidden />
            {LANE_TITLE[group.lane]} <span className="n">{group.works.length}</span>
          </h2>
          {group.works.map(view => <DeskWorkRow key={view.work.id} view={view} data={data} />)}
        </section>
      ))}
    </>
  )
}
