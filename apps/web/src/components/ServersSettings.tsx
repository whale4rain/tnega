import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { confirmDialog } from '../lib/dialogs'
import { errorText } from '../lib/hooks'
import type { LinkedServer } from '../lib/servers'
import { SettingsCard } from './SettingsCard'

/**
 * Settings → Servers, on this computer: tnega servers whose sessions list
 * next to this computer's own. This computer signs in once and keeps the
 * key; the server's folders then show in the sidebar under its name.
 */
export function ServersSettings({ onChanged }: { onChanged?: () => void }) {
  const [servers, setServers] = useState<LinkedServer[]>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [signingIn, setSigningIn] = useState<string>()
  const [label, setLabel] = useState('')
  const [url, setUrl] = useState('')

  useEffect(() => {
    let live = true
    api.servers().then(next => { if (live) setServers(next.servers) }, reason => { if (live) setError(errorText(reason)) })
    return () => { live = false }
  }, [])

  const replace = (server: LinkedServer) => {
    setServers(list => [...(list ?? []).filter(entry => entry.id !== server.id), server])
    onChanged?.()
  }

  const add = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !url.trim()) return
    setBusy(true)
    setError(undefined)
    try {
      const { server } = await api.linkServer(url, label.trim() || undefined)
      replace(server)
      setLabel('')
      setUrl('')
      if (!server.signedIn) setSigningIn(server.id)
    } catch (reason) {
      setError(errorText(reason))
    } finally {
      setBusy(false)
    }
  }

  const signOut = async (server: LinkedServer) => {
    setError(undefined)
    try {
      replace((await api.signOutServer(server.id)).server)
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const unlink = async (server: LinkedServer) => {
    if (!await confirmDialog({
      title: `Remove ${server.label}?`,
      message: 'Its sessions leave this list and this computer signs out of it. Nothing on the server is deleted; add it again to come back.',
      confirmLabel: 'Remove',
      danger: true,
    })) return
    setError(undefined)
    try {
      setServers((await api.unlinkServer(server.id)).servers)
      onChanged?.()
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  return (
    <>
      <SettingsCard
        title="Servers"
        description="Sessions on these tnega servers show in the sidebar next to this computer's, under the server's name. They run on the server; this computer only shows them."
      >
        {error && <div className="notice notice-error" role="alert">{error}</div>}
        {servers?.length === 0 && <p className="muted small">No servers yet.</p>}
        {servers && servers.length > 0 && (
          <ul className="server-list">
            {servers.map(server => (
              <li key={server.id} className="server-row">
                <div className="server-row-main">
                  <span className="server-row-text">
                    <span className="connection-name">{server.label}</span>
                    <span className="connection-detail">
                      {server.url} · {server.signedIn ? (server.login ? `signed in as ${server.login}` : 'no sign-in needed') : 'signed out'}
                    </span>
                  </span>
                  {!server.signedIn && signingIn !== server.id && (
                    <button type="button" className="button secondary small" aria-label={`Sign in to ${server.label}`} onClick={() => setSigningIn(server.id)}>Sign in</button>
                  )}
                  {server.signedIn && server.signIn && (
                    <button type="button" className="button ghost small" aria-label={`Sign out of ${server.label}`} onClick={() => void signOut(server)}>Sign out</button>
                  )}
                  {/* Admin, Desk and the rest of the server's own app; the desktop app opens it in the browser. */}
                  {/^https?:\/\//u.test(server.url) && <a className="button ghost small" href={server.url} target="_blank" rel="noreferrer" aria-label={`Open its own page: ${server.label}`}>Open its own page</a>}
                  <button type="button" className="button ghost small" aria-label={`Remove ${server.label}`} onClick={() => void unlink(server)}>Remove</button>
                </div>
                {signingIn === server.id && (
                  <ServerSignIn
                    server={server}
                    onCancel={() => setSigningIn(undefined)}
                    onSignedIn={next => { setSigningIn(undefined); replace(next) }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </SettingsCard>
      <SettingsCard title="Add a server" description="The address someone running a tnega server gave you. You sign in here next.">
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
            <button type="submit" className="button primary" disabled={busy || !url.trim()}>{busy ? 'Checking…' : 'Add server'}</button>
          </div>
        </form>
      </SettingsCard>
    </>
  )
}

function ServerSignIn({ server, onCancel, onSignedIn }: {
  server: LinkedServer
  onCancel: () => void
  onSignedIn: (server: LinkedServer) => void
}) {
  const [login, setLogin] = useState(server.login ?? '')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !login.trim() || !password) return
    setBusy(true)
    setError(undefined)
    try {
      onSignedIn((await api.signInServer(server.id, login.trim(), password)).server)
    } catch (reason) {
      setError(errorText(reason))
      setBusy(false)
    }
  }

  return (
    <form className="server-sign-in" onSubmit={event => void submit(event)} aria-label={`Sign in to ${server.label}`}>
      {error && <div className="notice notice-error" role="alert">{error}</div>}
      <div className="form-grid">
        <label className="field">
          <span className="field-label">User name</span>
          <input value={login} onChange={event => setLogin(event.target.value)} autoComplete="username" spellCheck={false} autoFocus />
        </label>
        <label className="field">
          <span className="field-label">Password</span>
          <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" />
        </label>
      </div>
      <div className="connection-form-actions">
        <button type="button" className="button ghost" onClick={onCancel}>Cancel</button>
        <button type="submit" className="button primary" disabled={busy || !login.trim() || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </div>
    </form>
  )
}
