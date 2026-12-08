import { useEffect, useState, type ReactNode } from 'react'
import { api, ApiError } from '../lib/api'
import { AccountContext, inviteFromLocation } from '../lib/account'
import { errorText } from '../lib/hooks'
import { HostContext, LEGACY_LOCAL_HOST, loadHost, type Host } from '../lib/host'
import type { AuthSession } from '../lib/types'
import { SignIn } from './SignIn'

const AUTH_CHECK_TIMEOUT_MS = 8_000

type Gate =
  | { kind: 'checking' }
  /** A local host: no accounts, nothing to sign in to. */
  | { kind: 'local' }
  | { kind: 'signed-in'; session: AuthSession }
  | { kind: 'sign-in' }
  | { kind: 'unreachable'; message: string }

/**
 * Asks the server who is signed in before the app loads. A local host has no
 * sign-in route (404) and goes straight on; a server answers 401 until
 * someone signs in, and the sign-in page (or the invite form, for a link
 * with `?invite=`) comes first.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<Gate>({ kind: 'checking' })
  const [invite, setInvite] = useState(() => inviteFromLocation())
  const [attempt, setAttempt] = useState(0)
  // What the host offers this person; asked once they are through (a member gets less than an owner).
  const [host, setHost] = useState<Host>()
  const through = gate.kind === 'local' || gate.kind === 'signed-in'
  // Asked again for each person: an invite can sign in someone else without leaving this page.
  const asker = gate.kind === 'signed-in' ? `account:${gate.session.account.id}` : gate.kind === 'local' ? 'local' : undefined
  useEffect(() => {
    if (!asker) {
      setHost(undefined)
      return
    }
    const controller = new AbortController()
    loadHost(controller.signal).then(setHost, () => {
      if (!controller.signal.aborted) setHost(LEGACY_LOCAL_HOST)
    })
    return () => controller.abort()
  }, [asker])

  useEffect(() => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, AUTH_CHECK_TIMEOUT_MS)
    api.authSession(controller.signal).then(
      session => {
        clearTimeout(timer)
        if (!controller.signal.aborted) setGate({ kind: 'signed-in', session })
      },
      reason => {
        clearTimeout(timer)
        if (controller.signal.aborted && !timedOut) return
        if (reason instanceof ApiError && reason.status === 401) {
          setGate({ kind: 'sign-in' })
          return
        }
        if (reason instanceof ApiError && reason.status === 404) {
          setGate({ kind: 'local' })
          return
        }
        if (timedOut) {
          setGate({ kind: 'unreachable', message: timedOut ? 'The server did not answer in time.' : errorText(reason) })
          return
        }
        setGate({ kind: 'local' })
      },
    )
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [attempt])

  if (gate.kind === 'unreachable') {
    return (
      <div className="splash">
        <span className="brand-mark large" aria-hidden />
        <h1>Can't reach the tnega server</h1>
        <p className="muted">{gate.message}</p>
        <div className="splash-actions">
          <button type="button" className="button primary" onClick={() => { setGate({ kind: 'checking' }); setAttempt(n => n + 1) }}>Retry</button>
        </div>
      </div>
    )
  }

  if (gate.kind === 'checking' || (through && !host && !(gate.kind === 'signed-in' && invite))) {
    return (
      <div className="splash">
        <span className="brand-mark large pulse" aria-hidden />
      </div>
    )
  }
  if (gate.kind === 'sign-in' || (gate.kind === 'signed-in' && invite)) {
    // Signed in already and opening an invite: the invite is for someone else, so sign in as them.
    return <SignIn invite={invite} onSignedIn={() => {
      if (invite) {
        // The code is spent; keep it out of the address and the history.
        history.replaceState(null, '', location.pathname + location.hash)
        setInvite(undefined)
      }
      setGate({ kind: 'checking' })
      setAttempt(n => n + 1)
    }} />
  }
  return (
    <AccountContext.Provider value={gate.kind === 'signed-in' ? gate.session : undefined}>
      <HostContext.Provider value={host ?? LEGACY_LOCAL_HOST}>{children}</HostContext.Provider>
    </AccountContext.Provider>
  )
}
