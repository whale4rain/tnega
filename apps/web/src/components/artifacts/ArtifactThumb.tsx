import { artifactKind } from '../project/Artifacts'

/**
 * A small drawn tile for an artifact's kind (docs/design/app.md, "Artifacts"):
 * a page has a heading, lines and a chart, a doc only lines, a sheet a grid,
 * slides a frame. Shapes, not icons, so the card reads at a glance.
 */
export function ArtifactThumb({ mediaType, size = 'small' }: { mediaType: string; size?: 'small' | 'large' }) {
  const kind = artifactKind(mediaType)
  return (
    <span className={`art-thumb art-thumb-${kind} is-${size}`} aria-hidden>
      {kind === 'page' && <><i className="t-head" /><i className="t-line" /><span className="t-bars"><i /><i className="t-accent" /><i /></span></>}
      {(kind === 'doc' || kind === 'text' || kind === 'pdf') && <><i className="t-head" /><i className="t-line" /><i className="t-line" /><i className="t-line short" /></>}
      {(kind === 'sheet' || kind === 'data') && <span className="t-grid">{Array.from({ length: 9 }, (_, index) => <i key={index} />)}</span>}
      {kind === 'slides' && <span className="t-slide"><i className="t-head" /><i className="t-line short" /></span>}
      {kind === 'image' && <span className="t-image"><i /></span>}
      {kind === 'code' && <><i className="t-line short" /><i className="t-line indent" /><i className="t-line indent" /><i className="t-line short" /></>}
    </span>
  )
}
