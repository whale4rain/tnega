import { useState } from 'react'
import type { DeskSource } from '@tnega/client/desk'
import { api } from '../../lib/api'
import type { DeskData } from './DeskApp'

/** What a Source kind listens to, in words; the GitHub kind hears mentions, issues, its PRs and CI. */
export function listensTo(source: DeskSource): string[] {
  const account = typeof source.config.account === 'string' ? source.config.account : undefined
  if (source.kind === 'github') {
    return [account ? `Mentions of @${account}` : 'Mentions', 'New issues and pull requests', 'Reviews and comments on its pull requests', 'Failed checks']
  }
  if (source.kind === 'slack' || source.kind === 'feishu') {
    return ['Mentions in channels it is in', 'Direct messages', 'Replies in threads it follows']
  }
  return []
}

const KIND_TITLE: Record<string, string> = { github: 'GitHub', slack: 'Slack', feishu: 'Feishu' }

/**
 * Sources (super-agent design, "Sources"): where tnega listens. A Source
 * only starts work when someone allowed asks there, or a rule allows it.
 */
export function DeskSources({ data }: { data: DeskData }) {
  const { sources, policy } = data.snapshot
  const [adding, setAdding] = useState(false)
  const [repo, setRepo] = useState('')
  const [account, setAccount] = useState('')
  const [added, setAdded] = useState<{ source: DeskSource; secret?: string } | undefined>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const origin = location.origin

  const run = async (task: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await task()
      await data.reload()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  const add = () => run(async () => {
    const result = await api.deskAddSource('github', { repo: repo.trim(), account: account.trim().replace(/^@/, '') })
    setAdded({ source: result.source, ...(result.hookSecret ? { secret: result.hookSecret } : {}) })
    setAdding(false)
    setRepo('')
    setAccount('')
  })

  return (
    <div className="desk-page wide">
      <div className="desk-head">
        <div>
          <h1 className="desk-title">Sources</h1>
          <p className="desk-lede">Where tnega listens. It only starts work when someone you allow asks there, or when one of your rules allows it.</p>
        </div>
        {!adding && <button type="button" className="desk-btn" onClick={() => setAdding(true)}>Add a source</button>}
      </div>
      {error && <div className="desk-notice err" role="alert"><div className="grow"><span>{error}</span></div></div>}

      {added && (
        <div className="desk-notice ok" role="status">
          <div className="grow">
            <strong>Added {added.source.name}. Point a GitHub webhook here:</strong>
            {added.source.hookPath && <span className="desk-secret">{origin}{added.source.hookPath}</span>}
            {added.secret && <><span>with this secret. It is shown once:</span><span className="desk-secret">{added.secret}</span></>}
            <span className="meta">Send issue comments, issues, pull requests, reviews and review comments, check runs and check suites. Then say who may ask in Rules.</span>
          </div>
          <button type="button" className="desk-btn small" onClick={() => setAdded(undefined)}>Done</button>
        </div>
      )}

      {adding && (
        <form className="desk-card desk-form" onSubmit={event => { event.preventDefault(); void add() }}>
          <div className="desk-h2">Add a GitHub repository</div>
          <div className="desk-form-row">
            <label>Repository<input className="desk-field" value={repo} onChange={event => setRepo(event.target.value)} placeholder="owner/name" required pattern="[\w.-]+/[\w.-]+" /></label>
            <label>tnega's GitHub account<input className="desk-field" value={account} onChange={event => setAccount(event.target.value)} placeholder="tnega-bot" required /></label>
          </div>
          <p className="meta">tnega answers as that account; people ask it by mentioning @account. Its token comes from the folder's GitHub key.</p>
          <div className="desk-actions">
            <button type="submit" className="desk-btn primary" disabled={busy}>Add</button>
            <button type="button" className="desk-btn quiet" onClick={() => setAdding(false)}>Cancel</button>
          </div>
        </form>
      )}

      {sources.length === 0 && !adding && <p className="desk-empty">No sources yet. Add a GitHub repository to start.</p>}
      <div className="desk-grid">
        {sources.map(source => {
          const part = policy.body.sources[source.id]
          const allowed = part?.allowed ?? []
          return (
            <div key={source.id} className="desk-card desk-source">
              <div className="desk-source-head">
                <span className="name">{KIND_TITLE[source.kind] ?? source.kind}</span>
                <span className="mono">{source.name}</span>
                {!source.enabled && <span className="desk-pill">Paused</span>}
              </div>
              <div className="desk-listen">{listensTo(source).map(entry => <span key={entry}>{entry}</span>)}</div>
              <div className="meta">{allowed.length === 0 ? 'Nobody may ask yet: add people in Rules.' : `Who can ask: ${allowed.join(', ')}`}{part?.bots.length ? ` · bots: ${part.bots.join(', ')}` : ''}</div>
              {source.hookPath && <div className="meta">Webhook <span className="mono">{origin}{source.hookPath}</span></div>}
              <div className="desk-actions">
                <a className="desk-btn" href="#desk/rules">Who can ask</a>
                <button type="button" className="desk-btn quiet" disabled={busy} onClick={() => void run(async () => { await api.deskSetSource(source.id, { enabled: !source.enabled }) })}>
                  {source.enabled ? 'Pause' : 'Listen again'}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
