import { useEffect, useState, type ReactNode } from 'react'
import { api, ApiError } from '../lib/api'
import { AccountContext, inviteFromLocation } from '../lib/account'
import { HostContext, LEGACY_LOCAL_HOST, loadHost, type Host } from '../lib/host'
import type { AuthSession } from '../lib/types'
import { SignIn } from './SignIn'

type Gate =
  | { kind: 'checking' }
  /** A local host: no accounts, nothing to sign in to. */
  | { kind: 'local' }
  | { kind: 'signed-in'; session: AuthSession }
  | { kind: 'sign-in' }

/**
 * Asks the server who is signed in before the app loads. A local host has no
 * sign-in route (404) and goes straight on; a server answers 401 until
 * someone signs in, and the sign-in page (or the invite form, for a link
 * with `?invite=`) comes first.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const [gate, setGate] = useState<Gate>({ kind: 'checking' })
  const [invite, setInvite] = useState(() => inviteFromLocation())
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

  const check = () => {
    api.authSession().then(
      session => setGate({ kind: 'signed-in', session }),
      reason => setGate(reason instanceof ApiError && reason.status === 401 ? { kind: 'sign-in' } : { kind: 'local' }),
    )
  }
  useEffect(check, [])

  if (gate.kind === 'checking' || (through && !host && !(gate.kind === 'signed-in' && invite))) return <div className="splash"><span className="brand-mark large pulse" aria-hidden /></div>
  if (gate.kind === 'sign-in' || (gate.kind === 'signed-in' && invite)) {
    // Signed in already and opening an invite: the invite is for someone else, so sign in as them.
    return <SignIn invite={invite} onSignedIn={() => {
      if (invite) {
        // The code is spent; keep it out of the address and the history.
        history.replaceState(null, '', location.pathname + location.hash)
        setInvite(undefined)
      }
      setGate({ kind: 'checking' })
      check()
    }} />
  }
  return (
    <AccountContext.Provider value={gate.kind === 'signed-in' ? gate.session : undefined}>
      <HostContext.Provider value={host ?? LEGACY_LOCAL_HOST}>{children}</HostContext.Provider>
    </AccountContext.Provider>
  )
}
