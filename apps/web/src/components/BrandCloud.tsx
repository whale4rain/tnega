import { useId } from 'react'
import { BRAND_CLOUD, BRAND_CLOUD_LIP } from '../lib/avatar'

/**
 * The Tnega mark inside a 64×64 SVG: the soft cloud, shaded from `--brand-cloud-top` to
 * `--brand-cloud-bottom` (ink on light, paper on dark), with a faint lip at its base.
 * Shared by the main agent's avatar and the welcome tile; `.brand-mark` draws the same
 * cloud in CSS.
 */
export function BrandCloud() {
  const shade = `brand-shade-${useId().replace(/:/g, '')}`
  return (
    <g className="brand-cloud">
      <defs>
        <linearGradient id={shade} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" style={{ stopColor: 'var(--brand-cloud-top)' }} />
          <stop offset="1" style={{ stopColor: 'var(--brand-cloud-bottom)' }} />
        </linearGradient>
      </defs>
      <path d={BRAND_CLOUD} fill={`url(#${shade})`} />
      <path d={BRAND_CLOUD_LIP} fill="none" style={{ stroke: 'var(--brand-cloud-lip)' }} strokeWidth="2.2" strokeLinecap="round" />
    </g>
  )
}
