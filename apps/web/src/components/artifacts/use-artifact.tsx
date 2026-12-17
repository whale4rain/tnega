import { Check } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { libraryApi, updatedWhen, type LibraryArtifact, type LibraryVersion } from '../../lib/library-api'
import type { MenuItem } from '../Menu'
import { ARTIFACT_KIND, artifactKind } from '../project/Artifacts'
import { artifactFileName, isTextArtifact, type BodyView } from './ArtifactBody'

const REFRESH_MS = 15_000

export interface ArtifactState {
  artifact?: LibraryArtifact | undefined
  error?: string | undefined
  /** The version on screen. */
  current?: LibraryVersion | undefined
  newest?: number | undefined
  /** The version before the one on screen, for Changes. */
  previous?: LibraryVersion | undefined
  show: (version: number) => void
  restore: (version: number) => void
  notice?: string | undefined
  say: (notice: string) => void
}

/**
 * One artifact, kept fresh while it is on screen: which version is shown (a new
 * version moves the view to it, unless the person chose an older one), restore,
 * and a short notice for what an action did.
 */
export function useArtifact(workspace: string, id: string, visible: boolean): ArtifactState {
  const [artifact, setArtifact] = useState<LibraryArtifact>()
  const [error, setError] = useState<string>()
  const [shown, setShown] = useState<number>()
  const [notice, setNotice] = useState<string>()

  const load = useCallback(() => libraryApi.item(workspace, id).then(next => {
    setArtifact(previous => (previous && previous.updatedAt === next.updatedAt ? previous : next))
    setError(undefined)
  }, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))), [workspace, id])

  useEffect(() => {
    if (!visible) return
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [visible, load])

  const newest = artifact?.versions.at(-1)?.version
  const previousNewest = useRef(newest)
  useEffect(() => {
    if (shown === undefined || shown === previousNewest.current) setShown(newest)
    previousNewest.current = newest
  }, [newest, shown])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(undefined), 2400)
    return () => window.clearTimeout(timer)
  }, [notice])

  const restore = useCallback((version: number) => {
    void libraryApi.restore(workspace, id, version).then(answer => {
      setArtifact(answer.artifact)
      setShown(answer.version.version)
      setNotice(`Restored as v${answer.version.version}`)
    }, (failure: unknown) => setNotice(failure instanceof Error ? failure.message : String(failure)))
  }, [workspace, id])

  const current = artifact && shown !== undefined ? artifact.versions.find(version => version.version === shown) ?? artifact.versions.at(-1) : undefined
  const previous = artifact && current ? artifact.versions.find(version => version.version === current.version - 1) : undefined
  return { artifact, error, current, newest, previous, show: setShown, restore, notice, say: setNotice }
}

/** The version button's menu: each version with when and its note, then Compare and Restore. */
export function versionMenu(state: ArtifactState, setView: (view: BodyView) => void): Array<MenuItem | 'separator'> {
  const { artifact, current, previous, newest } = state
  if (!artifact || !current) return []
  return [
    ...[...artifact.versions].reverse().map(version => ({
      key: `v${version.version}`,
      label: (
        <span className="art-ver">
          <span className="art-ver-head">
            <span className="art-ver-n">v{version.version}</span>
            <span className="art-ver-when">{updatedWhen(version.at)}</span>
            {version.version === current.version && <Check size={13} aria-label="Shown" />}
          </span>
          <span className="art-ver-note">{version.note ?? (version.by === 'user' ? 'Your change' : 'No note')}</span>
        </span>
      ),
      onSelect: () => { state.show(version.version); setView('page') },
    })),
    'separator',
    { key: 'compare', label: 'Compare with previous', disabled: !previous || !isTextArtifact(current.mediaType), onSelect: () => setView('changes') },
    { key: 'restore', label: `Restore v${current.version}`, disabled: current.version === newest, onSelect: () => state.restore(current.version) },
  ]
}

/** Export: Download, Copy (text kinds), Open in browser (this computer's host only). */
export function exportMenu(state: ArtifactState, workspace: string): MenuItem[] {
  const { artifact, current } = state
  if (!artifact || !current) return []
  const id = artifact.id
  const fileName = artifactFileName(artifact.title, current.mediaType)
  const text = isTextArtifact(current.mediaType)
  return [
    {
      key: 'download',
      label: 'Download',
      hint: fileName,
      onSelect: () => {
        void libraryApi.blob(workspace, id, current.version).then(blob => {
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = fileName
          link.click()
          window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        })
      },
    },
    {
      key: 'copy',
      label: 'Copy',
      hint: text ? 'The source' : 'Not text',
      disabled: !text,
      onSelect: () => {
        void libraryApi.text(workspace, id, current.version)
          .then(source => navigator.clipboard.writeText(source))
          .then(() => state.say('Copied'), () => state.say('Could not copy'))
      },
    },
    // The host serves it with a sandbox policy, so a page opened this way runs apart from the app.
    ...(workspace.startsWith('@') ? [] : [{
      key: 'browser',
      label: 'Open in browser',
      onSelect: () => {
        const query = new URLSearchParams({ id, version: String(current.version), workspace })
        window.open(`/api/artifacts/content?${query.toString()}`, '_blank', 'noopener')
      },
    }]),
  ]
}

export function kindLabel(mediaType: string): string {
  return ARTIFACT_KIND[artifactKind(mediaType)].label
}
