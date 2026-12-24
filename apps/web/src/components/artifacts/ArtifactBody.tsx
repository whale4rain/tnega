import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { addedWords, libraryApi } from '../../lib/library-api'
import { CodeBlock, Markdown } from '../Markdown'
import { PreviewView } from '../preview/FilePreview'
import { artifactKind, type ArtifactKind } from '../project/Artifacts'

export type BodyView = 'page' | 'changes' | 'source'

/** A part of the artifact a person pointed at to comment on, in the page's own coordinates. */
export interface PickedPart {
  x: number
  y: number
  /** What it is, for the note and the request: "the chart", "“Recommendation”". */
  part: string
  /** Picked inside the page's frame, whose scroll moves the marker. */
  frame: boolean
}

/** The words for a picked element: a chart, a table or an image by name, else its first words. */
export function describePart(element: Element | null): string {
  if (!element) return 'the page'
  if (element.closest('svg, canvas, figure')) return 'the chart'
  if (element.closest('table')) return 'the table'
  if (element.closest('img, picture')) return 'the image'
  const block = element.closest('h1, h2, h3, h4, h5, h6, p, li, blockquote, pre, td, th, button, a') ?? element
  const words = (block.textContent ?? '').replace(/\s+/gu, ' ').trim()
  if (!words) return 'the page'
  return `“${words.length > 60 ? `${words.slice(0, 57)}…` : words}”`
}

/**
 * A script added to a page's frame so a person can point at a part of it: the frame is
 * sandboxed without same-origin, so this app cannot read its document; the page tells
 * it what was clicked and how far it is scrolled, nothing else.
 */
const PICK_SCRIPT = `<script>(function(){var on=false;
function part(t){if(!t||!t.closest)return 'the page';if(t.closest('svg,canvas,figure'))return 'the chart';if(t.closest('table'))return 'the table';if(t.closest('img,picture'))return 'the image';
var b=t.closest('h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,td,th,button,a')||t;var w=(b.textContent||'').replace(/\\s+/g,' ').trim();if(!w)return 'the page';return '\u201c'+(w.length>60?w.slice(0,57)+'\u2026':w)+'\u201d'}
addEventListener('message',function(e){if(e.source!==parent||!e.data||e.data.type!=='tnega-comment')return;on=!!e.data.on;document.documentElement.style.cursor=on?'crosshair':''});
addEventListener('click',function(e){if(!on)return;e.preventDefault();e.stopPropagation();parent.postMessage({type:'tnega-pick',x:e.clientX+scrollX,y:e.clientY+scrollY,part:part(e.target)},'*')},true);
addEventListener('scroll',function(){parent.postMessage({type:'tnega-scroll',y:scrollY},'*')},{passive:true})})()</script>`

function withPickScript(html: string): string {
  return /<\/body>/iu.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/iu, `${PICK_SCRIPT}</body>`) : `${html}${PICK_SCRIPT}`
}

/** Kinds whose bytes are text this app renders itself; the rest go to the file viewers. */
const TEXT_KINDS: ReadonlySet<ArtifactKind> = new Set(['page', 'doc', 'data', 'code', 'text'])

export function isTextArtifact(mediaType: string): boolean {
  return TEXT_KINDS.has(artifactKind(mediaType)) && !/wordprocessingml|msword/u.test(mediaType)
}

/** A file name for viewers and downloads. */
export function artifactFileName(title: string, mediaType: string): string {
  const base = title.replace(/[\\/:*?"<>|]+/gu, ' ').replace(/\s+/gu, ' ').trim() || 'artifact'
  const extension = /html/u.test(mediaType) ? 'html' : /markdown/u.test(mediaType) ? 'md' : /csv/u.test(mediaType) ? 'csv'
    : /json/u.test(mediaType) ? 'json' : /svg/u.test(mediaType) ? 'svg' : /png/u.test(mediaType) ? 'png' : /jpe?g/u.test(mediaType) ? 'jpg'
    : /gif/u.test(mediaType) ? 'gif' : /webp/u.test(mediaType) ? 'webp' : /pdf/u.test(mediaType) ? 'pdf'
    : /wordprocessingml|msword/u.test(mediaType) ? 'docx' : /presentationml/u.test(mediaType) ? 'pptx' : /spreadsheetml/u.test(mediaType) ? 'xlsx' : 'txt'
  return `${base}.${extension}`
}

/** A page's or document's words, for the Changes view. */
export function plainText(text: string, mediaType: string): string {
  if (!/html/u.test(mediaType) || typeof DOMParser === 'undefined') return text
  const doc = new DOMParser().parseFromString(text, 'text/html')
  doc.querySelectorAll('script, style').forEach(node => node.remove())
  const blocks: string[] = []
  doc.body.querySelectorAll('h1, h2, h3, h4, p, li, td, th, figcaption, blockquote, pre').forEach(node => {
    const words = node.textContent?.replace(/\s+/gu, ' ').trim()
    if (words) blocks.push(words)
  })
  return blocks.length ? blocks.join('\n\n') : (doc.body.textContent ?? '').trim()
}

function csvRows(text: string): string[][] {
  const separator = text.includes('\t') && !text.includes(',') ? '\t' : ','
  return text.trim().split(/\r?\n/u).slice(0, 500).map(line => line.split(separator).map(cell => cell.replace(/^"|"$/gu, '')))
}

/**
 * One version of an artifact, drawn the way its kind reads best: a page in a
 * sandboxed frame (scripts, but no reach into this app), a doc as Markdown, a
 * sheet as a table, files through the workspace file viewers. `view` picks
 * the page, the words added since `compare`, or the source.
 */
export function ArtifactBody({ workspace, id, title, mediaType, version, view = 'page', compare, commenting = false, onPick, onFrameScroll }: {
  workspace: string
  id: string
  title: string
  mediaType: string
  version: number
  view?: BodyView
  /** The version to compare with in the Changes view. */
  compare?: number | undefined
  /** Clicks point at parts to comment on instead of acting on the page. */
  commenting?: boolean
  onPick?: ((pick: PickedPart) => void) | undefined
  /** The page's frame scrolled to this many pixels from its top. */
  onFrameScroll?: ((y: number) => void) | undefined
}) {
  const kind = artifactKind(mediaType)
  const text = isTextArtifact(mediaType)
  const [content, setContent] = useState<string>()
  const [before, setBefore] = useState<string>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (!text) return
    let live = true
    setContent(undefined)
    setError(undefined)
    libraryApi.text(workspace, id, version).then(value => { if (live) setContent(value) }, failure => { if (live) setError(failure instanceof Error ? failure.message : String(failure)) })
    return () => { live = false }
  }, [workspace, id, version, text])

  useEffect(() => {
    if (!text || view !== 'changes' || !compare) { setBefore(undefined); return }
    let live = true
    libraryApi.text(workspace, id, compare).then(value => { if (live) setBefore(value) }, () => { if (live) setBefore('') })
    return () => { live = false }
  }, [workspace, id, compare, view, text])

  const frame = useRef<HTMLIFrameElement>(null)
  const pick = useRef(onPick)
  const scrolled = useRef(onFrameScroll)
  useEffect(() => { pick.current = onPick; scrolled.current = onFrameScroll })
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return
      const data = event.data
      if (!data || typeof data !== 'object') return
      const type: unknown = Reflect.get(data, 'type')
      const x: unknown = Reflect.get(data, 'x')
      const y: unknown = Reflect.get(data, 'y')
      const part: unknown = Reflect.get(data, 'part')
      if (type === 'tnega-scroll' && typeof y === 'number') scrolled.current?.(y)
      if (type === 'tnega-pick' && typeof x === 'number' && typeof y === 'number') {
        pick.current?.({ x, y, part: typeof part === 'string' ? part.slice(0, 80) : 'the page', frame: true })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  const tell = useCallback(() => {
    frame.current?.contentWindow?.postMessage({ type: 'tnega-comment', on: commenting }, '*')
  }, [commenting])
  useEffect(tell, [tell])
  const page = useMemo(() => (content !== undefined ? withPickScript(content) : undefined), [content])

  const load = useCallback(() => libraryApi.blob(workspace, id, version), [workspace, id, version])
  const changes = useMemo(() => (view === 'changes' && content !== undefined && before !== undefined
    ? addedWords(plainText(before, mediaType), plainText(content, mediaType))
    : undefined), [view, content, before, mediaType])

  if (!text) return <div className="art-body art-file"><PreviewView workspace={workspace} path={artifactFileName(title, mediaType)} load={load} /></div>
  if (error) return <div className="notice notice-error" role="alert">{error}</div>
  if (content === undefined) return <div className="art-body"><div className="skeleton"><div className="skeleton-line w90" /><div className="skeleton-line w75" /></div></div>

  if (view === 'source') return <div className="art-body art-source"><CodeBlock code={content} language={kind === 'page' ? 'html' : kind === 'doc' ? 'markdown' : mediaType.split('/').pop()?.replace(/^x-/u, '')} /></div>
  if (view === 'changes') {
    if (!compare) return <div className="art-body art-paper"><p className="pull-quiet">This is the first version.</p></div>
    if (!changes) return <div className="art-body"><div className="skeleton"><div className="skeleton-line w90" /></div></div>
    return (
      <div className="art-body art-paper art-changes" aria-label={`Changes from v${compare}`}>
        {changes.map((part, index) => part.added ? <mark key={index} className="art-added">{part.text}</mark> : <span key={index}>{part.text}</span>)}
      </div>
    )
  }
  if (kind === 'page') return <iframe ref={frame} className="art-frame" title={title} sandbox="allow-scripts allow-forms allow-popups" srcDoc={page} onLoad={tell} />
  if (kind === 'doc') return <div className="art-body art-paper"><Markdown text={content} /></div>
  if (kind === 'data' && /csv|tab-separated/u.test(mediaType)) {
    const [head, ...rows] = csvRows(content)
    return (
      <div className="art-body art-sheet">
        <table className="art-table">
          {head && <thead><tr>{head.map((cell, index) => <th key={index}>{cell}</th>)}</tr></thead>}
          <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, column) => <td key={column}>{cell}</td>)}</tr>)}</tbody>
        </table>
      </div>
    )
  }
  return <div className="art-body art-source"><CodeBlock code={content} language={mediaType.split('/').pop()?.replace(/^x-/u, '')} /></div>
}
