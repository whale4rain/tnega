import { ArrowLeft, ArrowUp, ChevronDown, MessageSquare, Share } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { updatedWhen } from '../../lib/library-api'
import { useMediaQuery } from '../../lib/panels'
import { Menu, SHEET_QUERY } from '../Menu'
import { isTextArtifact, type BodyView } from './ArtifactBody'
import { CommentStage } from './CommentStage'
import { exportMenu, kindLabel, useArtifact, versionMenu } from './use-artifact'

const MOD = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'

/** What "Ask for a change" hands back to the task: the artifact it is about and the words. */
export interface ChangeRequest {
  artifactId: string
  title: string
  version: number
  /** The task that made it, where the request goes. */
  sessionId?: string | undefined
  text: string
}

/** The context a change request carries, so the agent revises this artifact rather than making a new one. */
export function changeContext(request: Omit<ChangeRequest, 'text' | 'sessionId'>): string {
  return `About the artifact “${request.title}” (artifact_id ${request.artifactId}, now v${request.version}). Publish the change as its next version with publish_artifact.`
}

/**
 * An artifact filling the main area (docs/design/app.md, "Artifacts", boards 26
 * and 28): Page / Changes from vN / Source, Comment and Export; the versions,
 * where it was made, and a composer to ask for a change. On a phone it is a
 * full-screen viewer: back, title and the version button in the header,
 * Comment / Share / Ask for a change at the foot.
 */
export function ArtifactFull({ workspace, id, taskTitle, sidebarOpen, onToggleSidebar, onBack, onOpenTask, onAsk }: {
  workspace: string
  id: string
  /** The title of the task that made it, when known. */
  taskTitle?: ((sessionId: string) => string | undefined) | undefined
  sidebarOpen: boolean
  onToggleSidebar: () => void
  /** Back to the chat (or the page) it was opened from. */
  onBack: () => void
  onOpenTask?: ((sessionId: string) => void) | undefined
  onAsk: (request: ChangeRequest) => void
}) {
  const state = useArtifact(workspace, id, true)
  const [view, setView] = useState<BodyView>('page')
  const [commenting, setCommenting] = useState(false)
  const [draft, setDraft] = useState('')
  const phone = useMediaQuery(SHEET_QUERY)
  const { artifact, current, newest, previous } = state

  if (!artifact || !current) {
    return (
      <main className="conversation art-page">
        {state.error ? <div className="notice notice-error" role="alert">{state.error}</div> : <div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w75" /></div>}
      </main>
    )
  }

  const kind = kindLabel(current.mediaType)
  const made = artifact.sessionId ? taskTitle?.(artifact.sessionId) : undefined
  const ask = (text: string) => onAsk({ artifactId: artifact.id, title: artifact.title, version: current.version, sessionId: artifact.sessionId, text })
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!draft.trim()) return
    ask(draft.trim())
    setDraft('')
  }
  const versionButton = (
    <Menu
      className="art-version"
      label={`Version ${current.version} of ${artifact.versions.length}`}
      trigger={<><span>v{current.version}</span>{!phone && <span className="art-version-of">of {artifact.versions.length}</span>}<ChevronDown size={12} aria-hidden /></>}
      items={versionMenu(state, setView)}
      align="end"
    />
  )
  const stageView = (
    <CommentStage
      workspace={workspace}
      id={id}
      title={artifact.title}
      mediaType={current.mediaType}
      version={current.version}
      view={view}
      compare={previous?.version}
      commenting={commenting}
      onSend={(_label, request) => ask(request)}
    />
  )

  if (phone) {
    return (
      <main className="conversation art-page is-phone" aria-label={artifact.title}>
        <header className="art-phone-head">
          <button type="button" className="icon-button" aria-label="Back" onClick={onBack}><ArrowLeft size={18} /></button>
          <h1 className="art-phone-title">{artifact.title}</h1>
          {versionButton}
        </header>
        {commenting && <p className="art-hint">Tap a part to comment on it.</p>}
        {stageView}
        <div className="art-phone-bar">
          <button type="button" className={`button secondary art-tool${commenting ? ' is-on' : ''}`} aria-pressed={commenting} onClick={() => { setCommenting(on => !on); setView('page') }}>
            <MessageSquare size={15} aria-hidden />Comment
          </button>
          <Menu className="button secondary art-tool" label="Share" side="top" trigger={<><Share size={15} aria-hidden />Share</>} items={exportMenu(state, workspace)} />
          <button type="button" className="button primary" onClick={() => ask('')}>Ask for a change</button>
        </div>
        {state.notice && <p className="art-notice" role="status">{state.notice}</p>}
      </main>
    )
  }

  const views: Array<{ value: BodyView; label: string; disabled?: boolean }> = [
    { value: 'page', label: kind },
    { value: 'changes', label: previous ? `Changes from v${previous.version}` : 'Changes', disabled: !previous || !isTextArtifact(current.mediaType) },
    { value: 'source', label: 'Source', disabled: !isTextArtifact(current.mediaType) },
  ]
  return (
    <main className="conversation art-page" aria-label={artifact.title}>
      <header className="conv-header">
        <button type="button" className="text-button header-sidebar-toggle" onClick={onToggleSidebar} aria-label="Show sidebar" title={`Show sidebar (${MOD}B)`}
          aria-hidden={sidebarOpen || undefined} tabIndex={sidebarOpen ? -1 : undefined}>
          Sidebar
        </button>
        <div className="conv-title-wrap">
          <div className="conv-title-row art-crumb">
            {made && artifact.sessionId && <><button type="button" className="text-button art-crumb-task" onClick={() => onOpenTask?.(artifact.sessionId ?? '')}>{made}</button><span aria-hidden>/</span></>}
            <h1 className="conv-title">{artifact.title}</h1>
          </div>
        </div>
        <button type="button" className="button ghost small" onClick={onBack}>Back to chat</button>
      </header>
      <div className="art-full">
        <div className="art-full-main">
          <div className="art-toolbar">
            <div className="art-views" role="radiogroup" aria-label="Show">
              {views.map(option => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={view === option.value}
                  disabled={option.disabled}
                  className="art-view-option"
                  onClick={() => { setView(option.value); if (option.value !== 'page') setCommenting(false) }}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {view === 'changes' && <span className="art-meta">Added words are tinted green</span>}
            <span className="art-toolbar-fill" />
            <button
              type="button"
              className={`button ghost small art-tool${commenting ? ' is-on' : ''}`}
              aria-pressed={commenting}
              onClick={() => { setCommenting(on => !on); setView('page') }}
            >
              <MessageSquare size={14} aria-hidden />Comment
            </button>
            <Menu className="button ghost small art-tool" label="Export" align="end" trigger={<><Share size={14} aria-hidden />Export</>} items={exportMenu(state, workspace)} />
          </div>
          {commenting && <p className="art-hint">Click a part of the {kind.toLowerCase()} to comment on it.</p>}
          {stageView}
          <form className="art-ask" onSubmit={submit}>
            <textarea
              className="art-ask-input"
              aria-label={`Ask for a change to this ${kind.toLowerCase()}`}
              placeholder={`Ask for a change to this ${kind.toLowerCase()}`}
              rows={1}
              value={draft}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />
            <button type="submit" className="art-ask-send" aria-label="Send" disabled={!draft.trim()}><ArrowUp size={16} /></button>
          </form>
        </div>
        <aside className="art-rail" aria-label="About this artifact">
          <h2 className="art-rail-label">Versions</h2>
          <div className="art-rail-versions">
            {[...artifact.versions].reverse().map(version => (
              <button
                key={version.version}
                type="button"
                className={`art-rail-version${version.version === current.version ? ' on' : ''}`}
                aria-current={version.version === current.version || undefined}
                onClick={() => { state.show(version.version); setView('page') }}
              >
                <span className="art-ver-head"><span className="art-ver-n">v{version.version}</span><span className="art-ver-when">{updatedWhen(version.at)}</span></span>
                <span className="art-ver-note">{version.note ?? (version.by === 'user' ? 'Your change' : 'No note')}</span>
              </button>
            ))}
          </div>
          {current.version !== newest && <button type="button" className="button secondary small art-rail-restore" onClick={() => state.restore(current.version)}>Restore v{current.version}</button>}
          <p className="art-rail-note">Every change tnega makes is a new version. Pick one to see it, or restore it.</p>
          {artifact.sessionId && (
            <>
              <h2 className="art-rail-label">Made in</h2>
              <button type="button" className="text-button art-rail-link" onClick={() => onOpenTask?.(artifact.sessionId ?? '')}>{made ?? 'Its task'}</button>
            </>
          )}
        </aside>
      </div>
      {state.notice && <p className="art-notice" role="status">{state.notice}</p>}
    </main>
  )
}
