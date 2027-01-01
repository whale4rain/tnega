import {
  ArrowLeft,
  ArrowRight,
  Plus,
  RotateCw,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import {
  browserCommand,
  browserTab,
  cancelPick,
  describePicked,
  drawnRect,
  fitBrowserPage,
  insertIntoComposer,
  keyInput,
  navigateBrowser,
  nearestZoom,
  pickElement,
  pickedLabel,
  pointAt,
  sendBrowserInput,
  setBrowserViewport,
  stepZoom,
  streamBrowserLive,
  wheelDelta,
  zoomKey,
  type LiveInput,
  type LiveTab,
} from '../../lib/browser-live'
import { boundsFollower, desktopBrowser, displayUrl, OVERLAY_SELECTOR, viewportRect, type DesktopBrowserBridge } from '../../lib/desktop-browser'

interface PageState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  /** The desktop view reports loading; the headless page only reports where it is. */
  loading?: boolean
  /** The desktop view's page zoom; the web app keeps its own. */
  zoom?: number
}

type ZoomStep = 'in' | 'out' | 'reset'

/** A navigation the user asked for that has not shown up in the page state yet. */
interface Pending {
  address: string
  /** The page's URL when it was asked for: any change means the navigation landed. */
  from: string
}

/** How long a typed address is held if the page never reports a new URL. */
const PENDING_TIMEOUT_MS = 30_000

const EMPTY: PageState = { url: 'about:blank', title: '', canGoBack: false, canGoForward: false }

/**
 * The agent's browser, inside the app, laid out like a browser: tabs, a
 * toolbar with the address and the element picker, and the page in a rounded
 * card that fills the rest of the panel. In the desktop app the page is a
 * native view laid over the card; in a web page it is a live screencast of
 * the server's headless browser rendered at the card's size. Either way you
 * browse the same tabs the agent drives.
 */
export function BrowserView({ width }: { width?: number | undefined }) {
  const bridge = desktopBrowser()
  const [state, setState] = useState(EMPTY)
  const [tabs, setTabs] = useState<LiveTab[]>([])
  const [error, setError] = useState<string | undefined>()
  const [picking, setPicking] = useState(false)
  // The web app zooms by rendering the page smaller and showing it larger,
  // which reflows it like a browser's zoom; the desktop view zooms itself.
  const [webZoom, setWebZoom] = useState(1)
  const zoom = bridge ? state.zoom ?? 1 : webZoom
  const changeZoom = useCallback((step: ZoomStep | number) => {
    if (bridge) {
      if (typeof step === 'string') bridge.command(step === 'in' ? 'zoom-in' : step === 'out' ? 'zoom-out' : 'zoom-reset')
      return
    }
    setWebZoom(current => typeof step === 'number' ? step : stepZoom(current, step))
  }, [bridge])
  const history = useRef<{ urls: string[]; index: number }>({ urls: [], index: -1 })
  // The screencast is written straight into the image element: a frame every
  // 66 ms through React state would re-render the tabs and toolbar on every
  // repaint of an animated page (carousels, ads) and make the panel crawl.
  const frameImage = useRef<HTMLImageElement>(null)
  const sawFrame = useRef(false)
  const [hasFrame, setHasFrame] = useState(false)

  // Tabs and page state come from the server in both hosts; frames only in the web app.
  useEffect(() => {
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout> | undefined
    const connect = () => {
      streamBrowserLive(event => {
        if (event.type === 'frame') {
          const image = frameImage.current
          if (!image) return
          image.src = `data:image/jpeg;base64,${event.data}`
          if (!sawFrame.current) {
            sawFrame.current = true
            setHasFrame(true)
          }
          return
        }
        setError(undefined)
        if (event.type === 'tabs') {
          setTabs(event.tabs)
        } else if (!bridge) {
          // The headless page reports no history of its own; approximate it for the buttons.
          const trail = history.current
          if (trail.urls[trail.index] !== event.url && event.url !== 'about:blank') {
            trail.urls = [...trail.urls.slice(0, trail.index + 1), event.url]
            trail.index = trail.urls.length - 1
          }
          setState({ url: event.url, title: event.title, canGoBack: trail.index > 0, canGoForward: trail.index < trail.urls.length - 1 })
        }
      }, controller.signal, { frames: !bridge }).catch(reason => {
        if (controller.signal.aborted) return
        setError(reason instanceof Error ? reason.message : String(reason))
        retry = setTimeout(connect, 2_000)
      })
    }
    connect()
    return () => {
      controller.abort()
      if (retry) clearTimeout(retry)
    }
  }, [bridge])

  useEffect(() => bridge?.onState(next => setState(next)), [bridge])

  // What the user typed stays in the address bar, and the bar shows progress,
  // until the page reports that it moved.
  const [pending, setPending] = useState<Pending | undefined>()
  useEffect(() => {
    if (pending && state.url !== pending.from) setPending(undefined)
  }, [pending, state.url])
  // Loading that finishes also settles it (the same URL again never changes the address).
  const wasLoading = useRef(false)
  useEffect(() => {
    if (wasLoading.current && !state.loading) setPending(undefined)
    wasLoading.current = state.loading === true
  }, [state.loading])
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => setPending(current => (current === pending ? undefined : current)), PENDING_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [pending])
  const navigate = (url: string) => {
    const next: Pending = { address: url, from: state.url }
    setPending(next)
    if (bridge) bridge.navigate(url)
    else {
      void navigateBrowser(url).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
        .finally(() => setPending(current => (current === next ? undefined : current)))
    }
  }
  const loading = Boolean(pending) || state.loading === true
  const command = (name: 'back' | 'forward' | 'reload') => bridge ? bridge.command(name) : void browserCommand(name).catch(() => {})

  const togglePick = async () => {
    if (picking) {
      void cancelPick().catch(() => {})
      return
    }
    setPicking(true)
    try {
      const picked = await pickElement()
      if (picked) {
        insertIntoComposer({
          context: { label: pickedLabel(picked.element), text: describePicked(picked.element) },
          ...(picked.image ? { images: [{ type: 'image', ...picked.image, name: `${picked.element.tag}.jpg` }] } : {}),
        })
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPicking(false)
    }
  }

  return (
    <div className="wb-view browser-view">
      <TabStrip
        tabs={tabs}
        onSelect={id => void browserTab('select', id).catch(() => {})}
        onClose={id => void browserTab('close', id).catch(() => {})}
        onNew={() => void browserTab('new').catch(() => {})}
      />
      <Toolbar state={state} pending={pending?.address} loading={loading} picking={picking} zoom={zoom} onZoom={changeZoom} onNavigate={navigate} onCommand={command} onPick={() => void togglePick()} />
      <FixedSizeNote size={tabs.find(tab => tab.active)?.size} />
      <div className="browser-card">
        {bridge
          ? <NativeViewport bridge={bridge} url={state.url} />
          : <LiveViewport image={frameImage} hasFrame={hasFrame} error={error} width={width} zoom={webZoom} onZoom={changeZoom} />}
        {picking && <div className="browser-pick-hint">Click an element to add it to your message · Esc to cancel</div>}
      </div>
    </div>
  )
}

function TabStrip({ tabs, onSelect, onClose, onNew }: {
  tabs: LiveTab[]
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onNew: () => void
}) {
  return (
    <div className="wb-toolbar">
      <div className="wb-subtabs" role="tablist" aria-label="Browser tabs">
        {tabs.map(tab => (
          <div key={tab.id} className={`wb-subtab${tab.active ? ' active' : ''}`} role="tab" aria-selected={tab.active} title={tab.url}>
            <button type="button" className="wb-subtab-main" onClick={() => onSelect(tab.id)}>
              <span>{tab.title || displayUrl(tab.url) || 'New tab'}</span>
            </button>
            <button type="button" className="wb-subtab-close" aria-label={`Close ${tab.title || 'tab'}`} onClick={() => onClose(tab.id)}>
              <X size={12} />
            </button>
          </div>
        ))}
      </div>
      <button type="button" className="icon-button small" aria-label="New tab" title="New tab" onClick={onNew}>
        <Plus size={14} />
      </button>
    </div>
  )
}

/**
 * The agent set the page to a fixed size (to check a phone layout, say). The
 * page stays that size until someone fits it back, and in the desktop view a
 * page wider than the panel is cut off at its edge, so say so and offer the way back.
 */
function FixedSizeNote({ size }: { size: { width: number; height: number } | undefined }) {
  if (!size) return null
  return (
    <div className="notice notice-info browser-size-note">
      <span>The agent set this page to {size.width} × {size.height}.</span>
      <button type="button" className="text-button" onClick={() => void fitBrowserPage().catch(() => {})}>Fit to panel</button>
    </div>
  )
}

function Toolbar({ state, pending, loading, picking, zoom, onZoom, onNavigate, onCommand, onPick }: {
  state: PageState
  /** The address the user just entered, shown until the page gets there. */
  pending: string | undefined
  loading: boolean
  picking: boolean
  zoom: number
  onZoom: (step: ZoomStep) => void
  onNavigate: (url: string) => void
  onCommand: (command: 'back' | 'forward' | 'reload') => void
  onPick: () => void
}) {
  const [address, setAddress] = useState('')
  const [editing, setEditing] = useState(false)
  const shown = pending ?? displayUrl(state.url)
  const percent = Math.round(zoom * 100)
  useEffect(() => {
    if (!editing) setAddress(shown)
  }, [shown, editing])
  return (
    <div className={`browser-toolbar${loading ? ' is-loading' : ''}`} aria-busy={loading}>
      <button type="button" className="icon-button small" aria-label="Back" title="Back" disabled={!state.canGoBack} onClick={() => onCommand('back')}>
        <ArrowLeft size={14} />
      </button>
      <button type="button" className="icon-button small" aria-label="Forward" title="Forward" disabled={!state.canGoForward} onClick={() => onCommand('forward')}>
        <ArrowRight size={14} />
      </button>
      <button type="button" className="icon-button small" aria-label="Reload" title="Reload" onClick={() => onCommand('reload')}>
        <RotateCw size={14} />
      </button>
      <form
        className="browser-address"
        onSubmit={event => {
          event.preventDefault()
          if (address.trim()) onNavigate(address.trim())
          setEditing(false)
          event.currentTarget.querySelector('input')?.blur()
        }}
      >
        <input
          value={address}
          placeholder="Search or enter an address"
          aria-label="Address"
          spellCheck={false}
          onFocus={event => { setEditing(true); event.currentTarget.select() }}
          onBlur={() => setEditing(false)}
          onChange={event => setAddress(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              setAddress(shown)
              event.currentTarget.blur()
            }
          }}
        />
      </form>
      <div className="browser-zoom" role="group" aria-label="Page zoom">
        <button type="button" className="text-button" aria-label="Zoom out" title="Zoom out (Ctrl −)" onClick={() => onZoom('out')}>−</button>
        <button
          type="button"
          className="text-button browser-zoom-level"
          aria-label={`Zoom ${percent}%, reset to 100%`}
          title="Reset zoom (Ctrl 0)"
          onClick={() => onZoom('reset')}
        >{percent}%</button>
        <button type="button" className="text-button" aria-label="Zoom in" title="Zoom in (Ctrl +)" onClick={() => onZoom('in')}>+</button>
      </div>
      <button
        type="button"
        className={`text-button${picking ? ' active' : ''}`}
        aria-label={picking ? 'Cancel picking' : 'Pick an element to chat about'}
        aria-pressed={picking}
        title="Pick an element to chat about"
        onClick={onPick}
      >Pick</button>
      {loading && <span className="browser-progress" role="progressbar" aria-label="Loading" />}
    </div>
  )
}

function EmptyPage({ children }: { children?: ReactNode }) {
  return (
    <div className="browser-empty">
      <p>{children ?? 'The agent opens pages here when it checks your frontend. You can browse too.'}</p>
    </div>
  )
}

/** Desktop: tell the main process where to put the native view. */
function NativeViewport({ bridge, url }: { bridge: DesktopBrowserBridge; url: string }) {
  const viewport = useRef<HTMLDivElement>(null)

  useEffect(() => { bridge.command('state') }, [bridge])

  // Keep the native view glued to the card, and out of the way of overlays.
  // The Workbench slides in and out by moving, not resizing, so transitions
  // anywhere in the page also start a frame-by-frame follow.
  useLayoutEffect(() => {
    const follower = boundsFollower({
      measure: () => viewportRect(viewport.current, Boolean(document.querySelector(OVERLAY_SELECTOR))),
      send: rect => bridge.setBounds(rect),
    })
    const follow = () => follower.follow()
    follow()
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(follow)
    if (viewport.current) resize?.observe(viewport.current)
    const overlays = new MutationObserver(follow)
    overlays.observe(document.body, { childList: true, subtree: true })
    const moves = ['resize', 'transitionrun', 'transitionstart', 'transitionend'] as const
    for (const name of moves) window.addEventListener(name, follow, true)
    return () => {
      follower.stop()
      resize?.disconnect()
      overlays.disconnect()
      for (const name of moves) window.removeEventListener(name, follow, true)
      bridge.setBounds(null)
    }
  }, [bridge])

  return (
    <div className="browser-viewport" ref={viewport}>
      {displayUrl(url) === '' && <EmptyPage />}
    </div>
  )
}

/** A finger has to move this far before a touch is a scroll rather than a tap. */
const DRAG_SLOP_PX = 8
/** Ctrl+wheel and trackpad pinches arrive as many small deltas; this much is one zoom step. */
const WHEEL_ZOOM_STEP = 60

interface Touch { x: number; y: number }

/** Web: render the page at the card's size and send the user's input back. */
function LiveViewport({ image, hasFrame, error, width, zoom, onZoom }: {
  image: RefObject<HTMLImageElement | null>
  hasFrame: boolean
  error: string | undefined
  width?: number | undefined
  zoom: number
  onZoom: (step: ZoomStep | number) => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const lastMove = useRef(0)

  const fit = useCallback(() => {
    const element = viewport.current
    if (!element || element.clientWidth < 10 || element.clientHeight < 10) return
    // Zoomed in, the page gets a smaller window and the picture is shown larger.
    void setBrowserViewport(element.clientWidth / zoom, element.clientHeight / zoom).catch(() => {})
  }, [zoom])

  // The page renders at exactly the card's size, so the picture fills it without scaling.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(fit, 150)
    }
    later()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(later)
    if (viewport.current) observer?.observe(viewport.current)
    window.addEventListener('resize', later)
    return () => {
      if (timer) clearTimeout(timer)
      observer?.disconnect()
      window.removeEventListener('resize', later)
    }
  }, [fit, width])

  const send = useCallback((input: LiveInput) => {
    void sendBrowserInput(input).catch(() => {})
  }, [])
  const at = useCallback((event: { clientX: number; clientY: number }) => {
    const element = image.current
    if (!element) return { x: 0, y: 0 }
    return pointAt(event, drawnRect(element.getBoundingClientRect(), { width: element.naturalWidth, height: element.naturalHeight }))
  }, [image])

  // Wheel is a native listener: React's is passive, and Ctrl+wheel (or a
  // trackpad pinch, which browsers report the same way) must not zoom the app.
  const onZoomRef = useRef(onZoom)
  useEffect(() => { onZoomRef.current = onZoom }, [onZoom])
  useEffect(() => {
    const element = image.current
    if (!element) return
    let pinched = 0
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (event.ctrlKey || event.metaKey) {
        pinched += event.deltaY * (event.deltaMode === 1 ? 20 : 1)
        if (Math.abs(pinched) < WHEEL_ZOOM_STEP && Math.abs(event.deltaY) < WHEEL_ZOOM_STEP) return
        onZoomRef.current(pinched < 0 ? 'in' : 'out')
        pinched = 0
        return
      }
      send({ kind: 'wheel', ...at(event), ...wheelDelta(event) })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [image, at, send])

  // Touch: one finger scrolls the page in any direction, two fingers pinch to
  // zoom; a touch that does not move is a tap, handled as a click.
  const touches = useRef(new Map<number, Touch>())
  const gesture = useRef<{ dragged: boolean; pinch?: { start: number; scale: number } }>({ dragged: false })
  const distance = () => {
    const [a, b] = [...touches.current.values()]
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0
  }
  const [pinchScale, setPinchScale] = useState<number | undefined>()
  const touchStart = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (event.pointerType !== 'touch') return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    if (touches.current.size === 0) gesture.current = { dragged: false }
    touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (touches.current.size === 2) gesture.current = { dragged: true, pinch: { start: distance(), scale: 1 } }
  }
  const touchMove = (event: ReactPointerEvent<HTMLImageElement>) => {
    const last = touches.current.get(event.pointerId)
    if (event.pointerType !== 'touch' || !last) return
    const next = { x: event.clientX, y: event.clientY }
    touches.current.set(event.pointerId, next)
    const pinch = gesture.current.pinch
    if (pinch) {
      if (pinch.start > 0) {
        pinch.scale = distance() / pinch.start
        setPinchScale(pinch.scale)
      }
      return
    }
    const dx = last.x - next.x
    const dy = last.y - next.y
    if (!gesture.current.dragged) {
      // Until the finger has moved this far from where it went down, it may still be a tap.
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) {
        touches.current.set(event.pointerId, last)
        return
      }
      gesture.current.dragged = true
    }
    // The finger moves the page under it, so the page scrolls the other way,
    // by as many page pixels as the finger moved over the picture.
    const element = image.current
    const drawn = element ? drawnRect(element.getBoundingClientRect(), { width: element.naturalWidth, height: element.naturalHeight }) : undefined
    const perPixel = element?.naturalWidth && drawn?.width ? element.naturalWidth / drawn.width : 1
    send({ kind: 'wheel', ...at({ clientX: next.x, clientY: next.y }), deltaX: dx * perPixel, deltaY: dy * perPixel })
  }
  const touchEnd = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (event.pointerType !== 'touch' || !touches.current.delete(event.pointerId)) return
    const pinch = gesture.current.pinch
    if (pinch && touches.current.size < 2) {
      gesture.current.pinch = undefined
      setPinchScale(undefined)
      if (Math.abs(pinch.scale - 1) > 0.05) onZoomRef.current(nearestZoom(zoom * pinch.scale))
    }
  }

  return (
    <div
      ref={viewport}
      className="browser-viewport browser-live"
      tabIndex={0}
      aria-label="Agent browser page"
      onKeyDown={event => {
        const step = zoomKey(event)
        if (step) {
          event.preventDefault()
          onZoom(step)
          return
        }
        const input = keyInput(event)
        if (!input) return
        event.preventDefault()
        send(input)
      }}
      onPaste={event => {
        const text = event.clipboardData.getData('text')
        if (!text) return
        event.preventDefault()
        send({ kind: 'text', text })
      }}
    >
      <img
        ref={image}
        alt="Agent browser page"
        draggable={false}
        style={{
          ...(hasFrame ? {} : { visibility: 'hidden' as const }),
          ...(pinchScale ? { transform: `scale(${pinchScale})` } : {}),
        }}
        onMouseDown={event => event.preventDefault()}
        onPointerDown={touchStart}
        onPointerMove={touchMove}
        onPointerUp={touchEnd}
        onPointerCancel={touchEnd}
        onClick={event => {
          event.currentTarget.parentElement?.focus()
          // A finger that scrolled or pinched was not a tap.
          if (gesture.current.dragged) {
            gesture.current.dragged = false
            return
          }
          send({ kind: 'click', ...at(event), clickCount: event.detail >= 2 ? 2 : 1 })
        }}
        onContextMenu={event => {
          event.preventDefault()
          send({ kind: 'click', ...at(event), button: 'right' })
        }}
        onMouseMove={event => {
          const now = Date.now()
          if (now - lastMove.current < 60) return
          lastMove.current = now
          send({ kind: 'move', ...at(event) })
        }}
      />
      {!hasFrame && <EmptyPage>{error ? `Connecting to the browser… (${error})` : undefined}</EmptyPage>}
    </div>
  )
}
