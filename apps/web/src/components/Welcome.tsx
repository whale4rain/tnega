import { useId, type CSSProperties } from 'react'
import { relativeTime } from '../lib/hooks'
import type { AgentType, SessionSummary } from '../lib/types'
import { BRAND_CLOUD, BRAND_CLOUD_CUTS } from '../lib/avatar'
import { recentSessions, welcomeGreeting } from '../lib/welcome'
import { StatusWord, type StatusKind } from './StatusWord'

/** Stagger for the welcome's entrance: each piece arrives a beat after the one above it. */
function beat(index: number): CSSProperties {
  return { animationDelay: `${index * 70}ms` }
}

/**
 * The Tnega sliced brand cloud on a matte raised squircle tile: clean Swiss
 * geometry, gently floating. Still when reduced motion is asked for.
 */
export function WelcomeUmbrella() {
  const mask = `welcome-brand-${useId().replace(/:/g, '')}`
  return (
    <div className="welcome-umbrella" aria-hidden>
      <svg viewBox="0 0 64 64" focusable="false">
        <defs>
          <mask id={mask}>
            <path d={BRAND_CLOUD} fill="white" />
            {BRAND_CLOUD_CUTS.ys.map(y => (
              <rect key={y} x="0" y={y} width="64" height={BRAND_CLOUD_CUTS.height} fill="black" />
            ))}
          </mask>
        </defs>
        <rect className="welcome-umbrella-body" width="64" height="64" mask={`url(#${mask})`} />
      </svg>
    </div>
  )
}

/** The brand cloud alone, small and still, to sit in a line of text. */
function WelcomeMark() {
  const mask = `welcome-mark-${useId().replace(/:/g, '')}`
  return (
    <svg className="welcome-mark" viewBox="0 0 64 64" focusable="false" aria-hidden>
      <defs>
        <mask id={mask}>
          <path d={BRAND_CLOUD} fill="white" />
          {BRAND_CLOUD_CUTS.ys.map(y => (
            <rect key={y} x="0" y={y} width="64" height={BRAND_CLOUD_CUTS.height} fill="black" />
          ))}
        </mask>
      </defs>
      <rect className="welcome-mark-body" width="64" height="64" mask={`url(#${mask})`} />
    </svg>
  )
}

/**
 * The top of an empty session, as Claude's app greets you (plain.md, "Chat column"): the mark and
 * one line of greeting in the serif, in a single tone, right above the composer.
 */
export function WelcomeHero({ agentType, now = new Date() }: { agentType: AgentType; now?: Date }) {
  const { hello, ask } = welcomeGreeting(now.getHours(), agentType)
  return (
    <div className="welcome-hero">
      <h2 className="welcome-greeting welcome-beat" style={beat(0)}>
        <WelcomeMark />
        <span>{hello} {ask}</span>
      </h2>
    </div>
  )
}

/** Whose turn a recent session is on: a status word, or when it last moved. */
function recentState(session: SessionSummary, when: string): { kind: StatusKind; note: string } {
  if (session.waiting) return { kind: 'you', note: 'waiting on you' }
  if (session.running) return { kind: 'working', note: `working · ${when}` }
  return { kind: 'idle', note: when }
}

/**
 * Recent sessions, under the composer: three cards side by side, as Claude's app shows recent
 * work. Each is the title, then at its foot a status word or when it last moved. One waiting on
 * you comes first and says "Your turn". Nothing when there are none.
 */
export function WelcomeRecent({ sessions, onOpen, now = Date.now() }: { sessions: readonly SessionSummary[]; onOpen: (id: string) => void; now?: number }) {
  const recent = recentSessions(sessions)
  if (recent.length === 0) return null
  return (
    <section className="welcome-recent welcome-beat" style={beat(2)} aria-labelledby="welcome-recent-label">
      <h3 id="welcome-recent-label" className="welcome-recent-label">Recent sessions</h3>
      <div className="welcome-recent-cards">
      {recent.map(session => {
        const title = session.title || 'Untitled session'
        const when = relativeTime(session.updatedAt, now)
        const state = recentState(session, when)
        return (
          <button
            key={session.id}
            type="button"
            className={`welcome-recent-row${session.waiting ? ' needs-you' : ''}`}
            aria-label={`${title}, ${state.note}`}
            onClick={() => onOpen(session.id)}
          >
            <span className="welcome-recent-title">{title}</span>
            {state.kind === 'idle'
              ? <span className="welcome-recent-time">{state.note}</span>
              : <StatusWord kind={state.kind} title={state.note} />}
          </button>
        )
      })}
      </div>
    </section>
  )
}
