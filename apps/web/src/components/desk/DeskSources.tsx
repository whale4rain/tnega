import { useState } from 'react'
import type { DeskSource, DeskSourceKind } from '@tnega/client/desk'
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

/** The kinds this server can add; an older server that does not say has GitHub alone. */
export function addableKinds(kinds: readonly DeskSourceKind[] | undefined): DeskSourceKind[] {
  return kinds?.length ? [...kinds] : [{ kind: 'github', title: 'GitHub', hookSecret: 'generated' }]
}

interface Field {
  key: string
  label: string
  placeholder: string
  pattern?: string
  optional?: boolean
  /** A credential: typed hidden, like the signing secret. */
  secret?: boolean
}

/** What each kind asks for when it is added; `secret` is the platform's own signing secret, never shown again. */
const FORMS: Record<string, { fields: Field[]; secret?: string; note: string }> = {
  github: {
    fields: [
      { key: 'repo', label: 'Repository', placeholder: 'owner/name', pattern: '[\\w.\\-]+/[\\w.\\-]+' },
      { key: 'account', label: "tnega's GitHub account", placeholder: 'tnega-bot' },
    ],
    note: "tnega answers as that account; people ask it by mentioning @account. Its token comes from the folder's GitHub key.",
  },
  slack: {
    fields: [
      { key: 'teamId', label: 'Workspace id', placeholder: 'T0123ABCD', pattern: '[TE][A-Z0-9]+' },
      { key: 'botUserId', label: "The app's bot user id", placeholder: 'U0123ABCD', pattern: '[UW][A-Z0-9]+' },
      { key: 'label', label: 'Name', placeholder: 'acme', optional: true },
    ],
    secret: 'Signing secret',
    note: 'From the Slack app\'s Basic Information page. Replies are written with the bot token saved in this folder\'s secrets as SLACK_BOT_TOKEN.',
  },
  feishu: {
    fields: [
      { key: 'appId', label: 'App id', placeholder: 'cli_a1b2c3', pattern: 'cli_[A-Za-z0-9]+' },
      { key: 'botOpenId', label: "The bot's open id", placeholder: 'ou_…', pattern: 'ou_[A-Za-z0-9]+' },
      { key: 'verificationToken', label: 'Verification Token', placeholder: 'from Events and callbacks', secret: true },
      { key: 'label', label: 'Name', placeholder: 'acme', optional: true },
    ],
    secret: 'Encrypt Key',
    note: 'From the app\'s Events and callbacks page; the app must have an Encrypt Key. Replies use the App Secret saved in this folder\'s secrets as FEISHU_APP_SECRET.',
  },
}

/** What to do on the platform once a Source is added. */
function setupSteps(kind: string): string {
  if (kind === 'slack') return 'Set it as the Request URL under Event Subscriptions, and subscribe the bot to app_mention, message.channels, message.groups and message.im. Then say who may ask in Rules (Slack user ids, U…).'
  if (kind === 'feishu') return 'Set it as the Request URL under Events and callbacks, and add the event im.message.receive_v1. Then say who may ask in Rules (Feishu open ids, ou_…).'
  return 'Send issue comments, issues, pull requests, reviews and review comments, check runs and check suites. Then say who may ask in Rules.'
}

/**
 * Sources (super-agent design, "Sources"): where tnega listens. A Source
 * only starts work when someone allowed asks there, or a rule allows it.
 */
export function DeskSources({ data }: { data: DeskData }) {
  const { sources, policy } = data.snapshot
  const kinds = addableKinds(data.snapshot.kinds)
  const [adding, setAdding] = useState<string | undefined>()
  const [values, setValues] = useState<Record<string, string>>({})
  const [secret, setSecret] = useState('')
  const [added, setAdded] = useState<{ source: DeskSource; secret?: string } | undefined>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const origin = location.origin
  const form = adding ? FORMS[adding] : undefined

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

  const open = (kind: string | undefined) => {
    setAdding(kind)
    setValues({})
    setSecret('')
  }

  const add = (kind: string) => run(async () => {
    const config: Record<string, string> = {}
    for (const field of FORMS[kind]?.fields ?? []) {
      const value = (values[field.key] ?? '').trim()
      if (value) config[field.key] = field.key === 'account' ? value.replace(/^@/, '') : value
    }
    const result = await api.deskAddSource(kind, config, FORMS[kind]?.secret ? secret.trim() : undefined)
    setAdded({ source: result.source, ...(result.hookSecret ? { secret: result.hookSecret } : {}) })
    open(undefined)
  })

  return (
    <div className="desk-page wide">
      <div className="desk-head">
        <div>
          <h1 className="desk-title">Sources</h1>
          <p className="desk-lede">Where tnega listens. It only starts work when someone you allow asks there, or when one of your rules allows it.</p>
        </div>
        {!adding && <button type="button" className="desk-btn" onClick={() => open(kinds[0]?.kind)}>Add a source</button>}
      </div>
      {error && <div className="desk-notice err" role="alert"><div className="grow"><span>{error}</span></div></div>}

      {added && (
        <div className="desk-notice ok" role="status">
          <div className="grow">
            <strong>Added {added.source.name}. Point {KIND_TITLE[added.source.kind] ?? added.source.kind} here:</strong>
            {added.source.hookPath && <span className="desk-secret">{origin}{added.source.hookPath}</span>}
            {added.secret && <><span>with this secret. It is shown once:</span><span className="desk-secret">{added.secret}</span></>}
            <span className="meta">{setupSteps(added.source.kind)}</span>
          </div>
          <button type="button" className="desk-btn small" onClick={() => setAdded(undefined)}>Done</button>
        </div>
      )}

      {adding && form && (
        <form className="desk-card desk-form" onSubmit={event => { event.preventDefault(); void add(adding) }}>
          <div className="desk-head" style={{ alignItems: 'center' }}>
            <div className="desk-h2">Add a source</div>
            {kinds.length > 1 && (
              <div className="desk-seg" role="radiogroup" aria-label="Kind of source">
                {kinds.map(kind => (
                  <button key={kind.kind} type="button" role="radio" aria-checked={adding === kind.kind} onClick={() => open(kind.kind)}>{kind.title}</button>
                ))}
              </div>
            )}
          </div>
          <div className="desk-form-grid">
            {form.fields.map(field => (
              <label key={field.key}>{field.label}{field.optional ? ' (optional)' : ''}
                <input className="desk-field" value={values[field.key] ?? ''} placeholder={field.placeholder} required={!field.optional}
                  {...(field.secret ? { type: 'password', autoComplete: 'off' } : {})}
                  {...(field.pattern ? { pattern: field.pattern } : {})}
                  onChange={event => { const value = event.target.value; setValues(current => ({ ...current, [field.key]: value })) }} />
              </label>
            ))}
            {form.secret && (
              <label>{form.secret}
                <input className="desk-field" type="password" autoComplete="off" value={secret} required onChange={event => setSecret(event.target.value)} />
              </label>
            )}
          </div>
          <p className="meta">{form.note}</p>
          <div className="desk-actions">
            <button type="submit" className="desk-btn primary" disabled={busy}>Add</button>
            <button type="button" className="desk-btn quiet" onClick={() => open(undefined)}>Cancel</button>
          </div>
        </form>
      )}

      {sources.length === 0 && !adding && <p className="desk-empty">No sources yet. Add {kinds.map(kind => kind.title).join(' or ')} to start.</p>}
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
              {source.hookPath && <div className="meta">Webhook <span className="mono desk-wrap">{origin}{source.hookPath}</span></div>}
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
