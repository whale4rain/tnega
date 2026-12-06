import { pullRequestMark } from '../lib/project-model'
import type { ProjectPullRequest, PullRequestState } from '../lib/project-types'

/** A pull request's state as the word a row shows (plain.md: words, not icons). */
export const PULL_REQUEST_WORD: Record<PullRequestState, string> = {
  open: 'PR open',
  draft: 'PR draft',
  merged: 'Merged',
  closed: 'PR closed',
}

/**
 * Where a project's pull requests stand, as two quiet words at the end of its row ("PR open",
 * "Merged"). The label lists each pull request and is its accessible name and tooltip.
 */
export function PullRequestMark({ pullRequests }: { pullRequests: readonly ProjectPullRequest[] | undefined }) {
  const mark = pullRequestMark(pullRequests)
  if (!mark) return null
  return (
    <span className={`pr-mark pr-${mark.state}`} role="img" aria-label={mark.label} title={mark.label}>
      {PULL_REQUEST_WORD[mark.state]}
    </span>
  )
}
