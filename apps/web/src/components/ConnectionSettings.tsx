import { Cloud, Laptop } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { confirmDialog } from '../lib/dialogs'
import { errorText } from '../lib/hooks'
import type { ConnectionState, ConnectionsBridge, DesktopServer } from '../lib/desktop-connections'
import { SettingsCard } from './SettingsCard'

/**
 * Settings → Connection, in the desktop app: show this computer's own tnega
 * or a tnega server. This computer's tnega keeps running while a server is
 * shown, so its sessions, routines and folders are all there on the way back.
 */
export function ConnectionSettings({ connections }: { connections: ConnectionsBridge }) {
  const [state, setState] = useState<ConnectionState>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [connectingId, setConnectingId] = useState<string>()
  const [label, setLabel] = useState('')
  const [url, setUrl] = useState('')

  useEffect(() => {
    let live = true
    connections.state().then(next => { if (live) setState(next) }, reason => { if (live) setError(errorText(reason)) })
    return () => { live = false }
  }, [connections])

  const use = async (id: string) => {
    if (busy || state?.active === id) return
    setBusy(true)
    setConnectingId(id)
    setError(undefined)
    try {
      const answer = await connections.use(id)
      // The window loads the other one now; until then show the choice.
      if ('error' in answer) setError(answer.error)
      else setState(answer.state)
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setBusy(false)
      setConnectingId(undefined)
    }
  }

  const add = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !url.trim()) return
    setBusy(true)
    setError(undefined)
    try {
      const added = await connections.add(label, url)
      if ('error' in added) {
        setError(added.error)
        return
      }
      setState(added.state)
      setLabel('')
      setUrl('')
      const answer = await connections.use(added.id)
      if ('error' in answer) setError(answer.error)
      else setState(answer.state)
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (server: DesktopServer) => {
    const confirmed = await confirmDialog({
      title: `Forget ${server.label}?`,
      message: state?.active === server.id
        ? 'The app goes back to this computer. Nothing on the server is deleted; add it again to come back.'
        : 'Nothing on the server is deleted; add it again to come back.',
      confirmLabel: 'Forget',
      danger: true,
    })
    if (!confirmed) return
    setError(undefined)
    try {
      const next = await connections.remove(server.id)
      if (next) setState(next)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const problem = error ?? state?.error
  return (
    <>
      <SettingsCard
        title={<span id="connection-label">Where this app works</span>}
        description="This computer runs sessions in folders on this computer. A tnega server runs them on the server, in your account there. This computer keeps running while you use a server."
      >
        {problem && <div className="notice notice-error" role="alert">{problem}</div>}
        <div className="connection-list" role="radiogroup" aria-labelledby="connection-label">
          <ConnectionRow
            id="local"
            label="This computer"
            detail="Folders, terminal and browser on this computer"
            local
            active={(state?.active ?? 'local') === 'local'}
            connecting={connectingId === 'local'}
            disabled={busy}
            onUse={() => void use('local')}
          />
          {state?.servers.map(server => (
            <ConnectionRow
              key={server.id}
              id={server.id}
              label={server.label}
              detail={server.url}
              active={state.active === server.id}
              connecting={connectingId === server.id}
              disabled={busy}
              onUse={() => void use(server.id)}
              onRemove={() => void remove(server)}
            />
          ))}
        </div>
      </SettingsCard>
      <SettingsCard title="Add a server" description="The address someone running a tnega server gave you. You sign in on the server's own page next.">
        <form className="connection-form" onSubmit={event => void add(event)}>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Address</span>
              <input value={url} onChange={event => setUrl(event.target.value)} placeholder="https://tnega.example.com" spellCheck={false} autoComplete="url" inputMode="url" />
            </label>
            <label className="field">
              <span className="field-label">Name (optional)</span>
              <input value={label} onChange={event => setLabel(event.target.value)} placeholder="Team server" />
            </label>
          </div>
          <div className="connection-form-actions">
            <button type="submit" className="button primary" disabled={busy || !url.trim()}>{busy ? 'Connecting…' : 'Add and connect'}</button>
          </div>
        </form>
      </SettingsCard>
    </>
  )
}

function ConnectionRow({ id, label, detail, local, active, connecting, disabled, onUse, onRemove }: {
  id: string
  label: string
  detail: string
  local?: boolean
  active: boolean
  connecting: boolean
  disabled: boolean
  onUse: () => void
  onRemove?: () => void
}) {
  const Icon = local ? Laptop : Cloud
  return (
    <div className={`connection-row${active ? ' active' : ''}`} data-connection={id}>
      <button
        type="button"
        role="radio"
        aria-checked={active}
        aria-label={active ? `${label}, connected` : `Connect to ${label}`}
        className="connection-choice"
        disabled={disabled}
        onClick={onUse}
      >
        <Icon size={15} aria-hidden />
        <span className="connection-text">
          <span className="connection-name">{label}</span>
          <span className="connection-detail">{detail}</span>
        </span>
        {active && <span className="connection-state">Connected</span>}
        {!active && connecting && <span className="connection-state">Connecting…</span>}
      </button>
      {onRemove && <button type="button" className="button ghost small" aria-label={`Forget ${label}`} onClick={onRemove}>Forget</button>}
    </div>
  )
}
