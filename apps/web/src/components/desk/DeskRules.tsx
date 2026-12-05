import { Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { DeskAdmissionRule, DeskPolicy } from '@tnega/client/desk'
import { api, ApiError } from '../../lib/api'
import type { DeskData } from './DeskApp'
import { loginList } from './model'

type Body = DeskPolicy['body']
type SourcePart = Body['sources'][string]

/** The form's copy of a Source's part: lists as typed text, so editing keeps the person's commas. */
interface PartDraft {
  allowed: string
  bots: string
  admission: DeskAdmissionRule[]
}

export interface RulesDraft {
  acceptMode: Body['acceptMode']
  rules: Body['rules']
  sources: Record<string, PartDraft>
}

export function draftOf(body: Body): RulesDraft {
  const sources: Record<string, PartDraft> = {}
  for (const [id, part] of Object.entries(body.sources)) {
    sources[id] = { allowed: part.allowed.join(', '), bots: part.bots.join(', '), admission: [...(part.admission ?? [])] }
  }
  return { acceptMode: body.acceptMode, rules: body.rules.map(rule => ({ ...rule })), sources }
}

/** The Policy body a draft saves as; Sources the draft never touched keep an empty part. */
export function bodyOf(draft: RulesDraft, sourceIds: readonly string[]): Body {
  const sources: Record<string, SourcePart> = {}
  for (const id of sourceIds) {
    const part = draft.sources[id]
    sources[id] = {
      allowed: loginList(part?.allowed ?? ''),
      bots: loginList(part?.bots ?? ''),
      ...(part?.admission.length ? { admission: part.admission.map(row => ({ from: row.from, ...(row.event ? { event: row.event } : {}), ...(row.topic?.trim() ? { topic: row.topic.trim() } : {}) })) } : {}),
    }
  }
  return {
    acceptMode: draft.acceptMode,
    rules: draft.rules.filter(rule => rule.id.trim() && rule.text.trim()).map(rule => ({ id: rule.id.trim(), text: rule.text.trim(), enabled: rule.enabled })),
    sources,
  }
}

/** How many things differ between two Policy bodies, for the save bar. */
export function changeCount(a: Body, b: Body): number {
  let changes = a.acceptMode === b.acceptMode ? 0 : 1
  const ids = new Set([...a.rules.map(rule => rule.id), ...b.rules.map(rule => rule.id)])
  for (const id of ids) {
    const left = a.rules.find(rule => rule.id === id)
    const right = b.rules.find(rule => rule.id === id)
    if (JSON.stringify(left) !== JSON.stringify(right)) changes += 1
  }
  for (const id of new Set([...Object.keys(a.sources), ...Object.keys(b.sources)])) {
    if (JSON.stringify(a.sources[id] ?? { allowed: [], bots: [] }) !== JSON.stringify(b.sources[id] ?? { allowed: [], bots: [] })) changes += 1
  }
  return changes
}

const FROM: ReadonlyArray<{ value: DeskAdmissionRule['from']; label: string }> = [
  { value: 'allowed', label: 'People who may ask' },
  { value: 'bots', label: 'Listed bots' },
  { value: 'anyone', label: 'Anyone' },
]
const EVENTS: ReadonlyArray<{ value: DeskAdmissionRule['event'] | ''; label: string }> = [
  { value: '', label: 'Any message' },
  { value: 'opened', label: 'Opens an issue or PR' },
  { value: 'comment', label: 'Comments' },
  { value: 'review', label: 'Reviews' },
  { value: 'check', label: 'A check fails' },
]

function eventOf(value: string): DeskAdmissionRule['event'] | undefined {
  return value === 'opened' || value === 'comment' || value === 'review' || value === 'check' ? value : undefined
}

function fromOf(value: string): DeskAdmissionRule['from'] {
  return value === 'bots' || value === 'anyone' ? value : 'allowed'
}

/**
 * Rules (super-agent design, "Rules"): who may give tnega work, and what it
 * may start by itself. Saving makes a new version; work already running is
 * told what changed.
 */
export function DeskRules({ data }: { data: DeskData }) {
  const { policy, sources } = data.snapshot
  const [base, setBase] = useState(policy)
  const [draft, setDraft] = useState(() => draftOf(policy.body))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState<number | undefined>()
  const sourceIds = sources.map(source => source.id)
  const body = bodyOf(draft, sourceIds)
  const changes = changeCount(bodyOf(draftOf(base.body), sourceIds), body)

  // A newer version saved elsewhere replaces an untouched form.
  if (policy.version !== base.version && changes === 0) {
    setBase(policy)
    setDraft(draftOf(policy.body))
  }

  const part = (id: string): PartDraft => draft.sources[id] ?? { allowed: '', bots: '', admission: [] }
  const setPart = (id: string, patch: Partial<PartDraft>) => setDraft(current => ({ ...current, sources: { ...current.sources, [id]: { ...part(id), ...patch } } }))
  const setRule = (index: number, patch: Partial<Body['rules'][number]>) => setDraft(current => ({ ...current, rules: current.rules.map((rule, at) => at === index ? { ...rule, ...patch } : rule) }))

  const save = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const result = await api.deskSavePolicy(body, base.version)
      setBase(result.policy)
      setDraft(draftOf(result.policy.body))
      setSaved(result.policy.version)
      await data.reload()
    } catch (caught) {
      setError(caught instanceof ApiError && caught.status === 409
        ? 'The rules were changed somewhere else since you opened them. Discard to see the new version, then make your change again.'
        : caught instanceof Error ? caught.message : String(caught))
    } finally {
      setBusy(false)
    }
  }

  const discard = () => {
    setBase(policy)
    setDraft(draftOf(policy.body))
    setError(undefined)
  }

  return (
    <>
      <div className="desk-page wide">
        <div className="desk-head">
          <div>
            <h1 className="desk-title">Rules</h1>
            <p className="desk-lede">Who may give tnega work, and what it may start by itself. Text in an issue, a comment or a page can never change these.</p>
          </div>
          <span className="meta">Version {base.version} · saved {new Date(base.savedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
        </div>
        {saved && changes === 0 && <div className="desk-notice ok" role="status"><div className="grow"><span>Saved as version {saved}. Open work under the old version was told what changed for it.</span></div></div>}

        <section className="desk-entry" style={{ gap: 12 }} aria-label="Who can ask">
          <h2 className="desk-h2">Who can ask</h2>
          {sources.length === 0 && <p className="desk-empty">Add a source first, in <a href="#desk/sources">Sources</a>.</p>}
          {sources.map(source => {
            const entry = part(source.id)
            return (
              <div key={source.id} className="desk-card desk-form">
                <div className="desk-source-head"><span className="name">{source.kind === 'github' ? 'GitHub' : source.kind}</span><span className="mono">{source.name}</span></div>
                <div className="desk-form-row">
                  <label>People who may ask (logins)<input className="desk-field" value={entry.allowed} onChange={event => setPart(source.id, { allowed: event.target.value })} placeholder="alice, bob" /></label>
                  <label>Bots it listens to<input className="desk-field" value={entry.bots} onChange={event => setPart(source.id, { bots: event.target.value })} placeholder="ci[bot]" /></label>
                </div>
                <p className="meta">A mention from someone listed is a request. A listed bot, or a message a row below lets in, is only a suggestion: it needs one of your rules before it becomes work.</p>
                {entry.admission.map((row, index) => (
                  <div key={index} className="desk-admission">
                    <select className="desk-field" aria-label="From" value={row.from} onChange={event => setPart(source.id, { admission: entry.admission.map((other, at) => at === index ? { ...other, from: fromOf(event.target.value) } : other) })}>
                      {FROM.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                    <select className="desk-field" aria-label="When" value={row.event ?? ''} onChange={event => {
                      const next = eventOf(event.target.value)
                      setPart(source.id, { admission: entry.admission.map((other, at) => at === index ? { from: other.from, ...(other.topic ? { topic: other.topic } : {}), ...(next ? { event: next } : {}) } : other) })
                    }}>
                      {EVENTS.map(option => <option key={option.label} value={option.value ?? ''}>{option.label}</option>)}
                    </select>
                    <input className="desk-field" aria-label="Where (topic, such as issue/ or check/main)" placeholder="anywhere, or issue/, check/main" value={row.topic ?? ''}
                      onChange={event => setPart(source.id, { admission: entry.admission.map((other, at) => at === index ? { ...other, topic: event.target.value } : other) })} />
                    <button type="button" className="desk-btn quiet small" aria-label="Remove this row" onClick={() => setPart(source.id, { admission: entry.admission.filter((_, at) => at !== index) })}><Trash2 size={14} aria-hidden /></button>
                  </div>
                ))}
                <div><button type="button" className="desk-btn quiet small" aria-label="Let in more without a mention" onClick={() => setPart(source.id, { admission: [...entry.admission, { from: 'anyone', event: 'opened', topic: 'issue/' }] })}><Plus size={14} aria-hidden />Let in more without a mention</button></div>
              </div>
            )
          })}
        </section>

        <section className="desk-entry" style={{ gap: 12 }} aria-label="What it may start by itself">
          <div className="desk-head" style={{ alignItems: 'center' }}>
            <div><h2 className="desk-h2">What it may start by itself</h2></div>
            <button type="button" className="desk-btn" aria-label="New rule" onClick={() => setDraft(current => ({ ...current, rules: [...current.rules, { id: `rule-${current.rules.length + 1}`, text: '', enabled: true }] }))}><Plus size={14} aria-hidden />New rule</button>
          </div>
          {draft.rules.length === 0 && <p className="desk-empty">No rules. Suggestions from bots and strangers are set aside.</p>}
          {draft.rules.map((rule, index) => (
            <div key={index} className="desk-card desk-form">
              <div className="desk-form-row" style={{ alignItems: 'center' }}>
                <label>Name<input className="desk-field" value={rule.id} onChange={event => setRule(index, { id: event.target.value.replace(/\s+/g, '-') })} /></label>
                <span style={{ flex: 'none', minWidth: 0, display: 'flex', gap: 8, alignItems: 'center' }}>
                  <label className="desk-check" style={{ flexDirection: 'row' }}><input type="checkbox" checked={rule.enabled} onChange={event => setRule(index, { enabled: event.target.checked })} />On</label>
                  <button type="button" className="desk-btn quiet small" aria-label={`Remove rule ${rule.id}`} onClick={() => setDraft(current => ({ ...current, rules: current.rules.filter((_, at) => at !== index) }))}><Trash2 size={14} aria-hidden /></button>
                </span>
              </div>
              <label>When…, do…<textarea className="desk-field" value={rule.text} onChange={event => setRule(index, { text: event.target.value })} placeholder="When CI on main fails in a test that passed before, find the flake and open a draft pull request. Don't merge." /></label>
            </div>
          ))}
          <p className="meta">Whether rules only watch or may act is set in <a href="#desk/forecast">Forecast</a>. Merging is always yours.</p>
        </section>
        {error && <div className="desk-notice err" role="alert"><div className="grow"><span>{error}</span></div></div>}
      </div>
      {changes > 0 && (
        <div className="desk-savebar" role="region" aria-label="Unsaved changes">
          <span className="grow">{changes === 1 ? '1 change' : `${changes} changes`}. Saving makes version {base.version + 1}; work already running is told what changed for it.</span>
          <button type="button" className="desk-btn quiet" onClick={discard} disabled={busy}>Discard</button>
          <button type="button" className="desk-btn primary" onClick={() => void save()} disabled={busy}>Save as version {base.version + 1}</button>
        </div>
      )}
    </>
  )
}
