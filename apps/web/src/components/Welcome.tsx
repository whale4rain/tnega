import type { CSSProperties } from 'react'
import type { AgentType } from '../lib/types'
import { BrandCloud } from './BrandCloud'
import { welcomeGreeting } from '../lib/welcome'

/** Stagger for the welcome's entrance: each piece arrives a beat after the one above it. */
function beat(index: number): CSSProperties {
  return { animationDelay: `${index * 70}ms` }
}

/**
 * The Tnega soft cloud on a raised squircle tile, gently floating. Still when
 * reduced motion is asked for.
 */
export function WelcomeUmbrella() {
  return (
    <div className="welcome-umbrella" aria-hidden>
      <svg viewBox="7 7 50 50" focusable="false">
        <BrandCloud />
      </svg>
    </div>
  )
}

/**
 * The top of a new task (docs/design/app.md, "Home"): one line of greeting by the time of day,
 * in the serif, above the composer. Nothing else: no mark, no question.
 */
export function WelcomeHero({ agentType, now = new Date() }: { agentType: AgentType; now?: Date }) {
  const { hello } = welcomeGreeting(now.getHours(), agentType)
  return (
    <div className="welcome-hero">
      <h2 className="welcome-greeting welcome-beat" style={beat(0)}>{hello.replace(/\.$/, '')}</h2>
    </div>
  )
}
