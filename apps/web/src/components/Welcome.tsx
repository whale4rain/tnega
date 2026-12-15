import { useId, type CSSProperties } from 'react'
import type { AgentType } from '../lib/types'
import { BRAND_CLOUD, BRAND_CLOUD_CUTS } from '../lib/avatar'
import { welcomeGreeting } from '../lib/welcome'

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
