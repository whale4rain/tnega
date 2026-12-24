import { ChevronDown, Expand, MessageSquare, Share } from 'lucide-react'
import { useState } from 'react'
import { updatedWhen } from '../../lib/library-api'
import { Menu } from '../Menu'
import type { BodyView } from './ArtifactBody'
import { CommentStage } from './CommentStage'
import { exportMenu, kindLabel, useArtifact, versionMenu } from './use-artifact'

export { commentRequest } from './CommentStage'

/**
 * An artifact as a side-panel tab (docs/design/app.md, "Artifacts"): the
 * version button with each version's one line, Comment, Export and Open full
 * over the artifact itself.
 */
export function ArtifactPanel({ workspace, id, visible, onOpenFull }: {
  workspace: string
  id: string
  visible: boolean
  /** Fill the main area with it. */
  onOpenFull?: (() => void) | undefined
}) {
  const state = useArtifact(workspace, id, visible)
  const [view, setView] = useState<BodyView>('page')
  const [commenting, setCommenting] = useState(false)
  const { artifact, current, newest, previous } = state

  if (state.error && !artifact) return <div className="wb-view art-view"><div className="notice notice-error" role="alert">{state.error}</div></div>
  if (!artifact || !current) return <div className="wb-view art-view"><div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w75" /></div></div>

  const kind = kindLabel(current.mediaType)
  const by = current.by === 'agent' ? 'tnega' : 'you'
  return (
    <div className="wb-view art-view">
      <div className="art-toolbar">
        <Menu
          className="art-version"
          label={`Version ${current.version} of ${artifact.versions.length}`}
          trigger={<><span>v{current.version}</span><span className="art-version-of">of {artifact.versions.length}</span><ChevronDown size={12} aria-hidden /></>}
          items={versionMenu(state, setView)}
        />
        <span className="art-meta">{kind} · {current.version === newest ? `updated ${updatedWhen(current.at)} by ${by}` : `an older version, from ${updatedWhen(current.at)}`}</span>
        <span className="art-toolbar-fill" />
        {view !== 'page' && <button type="button" className="button ghost small" onClick={() => setView('page')}>Back to page</button>}
        <button
          type="button"
          className={`button ghost small art-tool${commenting ? ' is-on' : ''}`}
          aria-pressed={commenting}
          onClick={() => { setCommenting(on => !on); setView('page') }}
        >
          <MessageSquare size={14} aria-hidden />Comment
        </button>
        <Menu className="button ghost small art-tool" label="Export" align="end" trigger={<><Share size={14} aria-hidden />Export</>} items={exportMenu(state, workspace)} />
        {onOpenFull && (
          <button type="button" className="button ghost small art-tool" aria-label="Expand to full view" title="Expand to full view" onClick={onOpenFull}>
            <Expand size={14} aria-hidden />Expand
          </button>
        )}
      </div>
      {commenting && <p className="art-hint">Click a part of the {kind.toLowerCase()} to comment on it.</p>}
      <CommentStage
        workspace={workspace}
        id={id}
        title={artifact.title}
        mediaType={current.mediaType}
        version={current.version}
        view={view}
        compare={previous?.version}
        commenting={commenting}
        onSent={() => state.say('Added to your message')}
      />
      {state.notice && <p className="art-notice" role="status">{state.notice}</p>}
    </div>
  )
}
