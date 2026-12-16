import { useEffect, useState } from 'react'
import { GitPullRequest } from 'lucide-react'
import { pullsApi, type PullDetail } from '../../lib/pulls-api'
import { Signal } from '../Signal'

const REFRESH_MS = 60_000

/**
 * The one card a task's chat shows for its pull request (docs/design/app.md,
 * "GitHub"): number and title, then checks and open comments in grey, with a
 * rust dot when it needs you. Pressing it opens the Pull request tab.
 */
export function PullRequestCard({ workspace, url, onOpen }: { workspace: string; url: string; onOpen: () => void }) {
  const [detail, setDetail] = useState<PullDetail>()
  useEffect(() => {
    let live = true
    setDetail(undefined)
    const load = () => pullsApi.view(workspace, url).then(next => { if (live) setDetail(next) }, () => undefined)
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => { live = false; window.clearInterval(timer) }
  }, [workspace, url])

  const number = /\/pull\/(\d+)/u.exec(url)?.[1] ?? ''
  const title = detail ? `PR #${detail.number} · ${detail.title}` : `PR #${number}`
  const line = detail ? cardLine(detail) : url.replace(/^https:\/\/github\.com\//u, '')
  const needsYou = detail !== undefined && detail.state !== 'merged' && detail.state !== 'closed' && !detail.autoMerge
    && (!detail.mine || detail.readiness.ready || detail.checks.some(check => check.status === 'failed') || detail.threads.some(thread => !thread.resolved && thread.comments.length > 0))
  return (
    <button type="button" className="pull-card" onClick={onOpen} aria-label={`Open pull request: ${title}${needsYou ? ', needs you' : ''}`}>
      <GitPullRequest size={14} className="pull-card-icon" aria-hidden />
      <span className="pull-card-lines">
        <span className="pull-card-title">{title}</span>
        <span className="pull-card-line">{line}</span>
      </span>
      {needsYou && <Signal signal="you" />}
    </button>
  )
}

function cardLine(detail: PullDetail): string {
  if (detail.state === 'merged') return 'Merged'
  if (detail.state === 'closed') return 'Closed'
  const parts: string[] = []
  if (detail.checks.length) parts.push(`${detail.checks.filter(check => check.status === 'passed').length} of ${detail.checks.length} checks`)
  const open = detail.threads.filter(thread => !thread.resolved && thread.comments.length).length
  if (open) parts.push(open === 1 ? '1 review comment' : `${open} review comments`)
  if (detail.readiness.ready) parts.push('ready to merge')
  return parts.join(' · ') || (detail.state === 'draft' ? 'Draft' : 'Open')
}
