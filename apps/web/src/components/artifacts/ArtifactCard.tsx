import { useContext, useEffect, useState } from 'react'
import { libraryApi, updatedWhen, type LibraryArtifact } from '../../lib/library-api'
import { LinkContext } from '../../lib/links'
import type { PublishedArtifact } from '../../lib/reply'
import { ARTIFACT_KIND, artifactKind } from '../project/Artifacts'
import { ArtifactThumb } from './ArtifactThumb'

/**
 * The one card a turn shows for an artifact it made (docs/design/app.md,
 * "Artifacts"): a small tile of its kind, the title, then "Page · v3 · updated
 * now" in grey, and Open. Pressing it opens the artifact as a side-panel tab.
 */
export function ArtifactCard({ artifact, onOpen }: { artifact: PublishedArtifact; onOpen?: ((id: string, title: string) => void) | undefined }) {
  const { workspace } = useContext(LinkContext)
  const [stored, setStored] = useState<LibraryArtifact>()
  useEffect(() => {
    if (!workspace) return
    let live = true
    libraryApi.item(workspace, artifact.id).then(next => { if (live) setStored(next) }, () => undefined)
    return () => { live = false }
  }, [workspace, artifact.id, artifact.version])

  const title = stored?.title ?? artifact.title
  const kind = ARTIFACT_KIND[artifactKind(artifact.mediaType)].label
  const at = stored?.versions.find(version => version.version === artifact.version)?.at
  const line = [kind, `v${artifact.version}`, at ? `updated ${updatedWhen(at)}` : ''].filter(Boolean).join(' · ')
  return (
    <button
      type="button"
      className="art-card"
      onClick={() => onOpen?.(artifact.id, title)}
      disabled={!onOpen}
      aria-label={`Open ${title}, ${line}`}
    >
      <ArtifactThumb mediaType={artifact.mediaType} />
      <span className="art-card-lines">
        <span className="art-card-title">{title}</span>
        <span className="art-card-line">{line}</span>
      </span>
      {onOpen && <span className="art-card-open" aria-hidden>Open</span>}
    </button>
  )
}
