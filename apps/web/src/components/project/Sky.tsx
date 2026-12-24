import { ChevronLeft, Pause, Play } from 'lucide-react'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { BRAND_CLOUD, BRAND_CLOUD_LIP } from '../../lib/avatar'
import type { ProjectState } from '../../lib/project-model'
import type { ArtifactFact } from '../../lib/project-types'
import { projectSky, skyMoments, skySummary, WEATHER_LABEL, type Sky, type SkyCloud, type SkyDrop, type SkyMade, type SkyWeather } from '../../lib/sky'
import { useSnowing } from '../Snowfall'

/** How often the live sky reads the clock: drops land, arcs fade, "today" rolls over. */
const TICK_MS = 1000
/** One replay step while playing. */
const PLAY_STEP_MS = 1100

interface Sizes {
  coordinator: number
  cloud: number
  small: number
  rain: number
  /** Height of the coordinator's block, from the top of the sky to where the winds start. */
  head: number
  /** Gap the winds cross between the coordinator and the row of threads. */
  gap: number
  lane: number
  /** The narrowest a lane may get before the row wraps. */
  narrow: number
}

const FULL: Sizes = { coordinator: 104, cloud: 84, small: 56, rain: 40, head: 172, gap: 56, lane: 168, narrow: 124 }
const COMPACT: Sizes = { coordinator: 76, cloud: 62, small: 46, rain: 28, head: 136, gap: 44, lane: 136, narrow: 108 }

/** The rain each weather lets fall: how many drops and how fast. */
const RAIN: Partial<Record<SkyWeather, { drops: number; seconds: number }>> = {
  working: { drops: 3, seconds: 1.15 },
  spawning: { drops: 3, seconds: 1.15 },
  busy: { drops: 5, seconds: 0.8 },
}

/**
 * The soft one-piece cloud: the brand outline with its lip, shaded top to bottom. Its colours
 * come from the weather class around it (styles/project.css, "Sky").
 */
function Cloud({ width, ink = false }: { width: number; ink?: boolean }) {
  const id = useId()
  return (
    <svg className={`sky-cloud-shape${ink ? ' ink' : ''}`} width={width} height={Math.round(width * 46 / 54)} viewBox="5 5 54 46" aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="sky-cloud-top" />
          <stop offset="1" className="sky-cloud-bottom" />
        </linearGradient>
      </defs>
      <path d={BRAND_CLOUD} fill={`url(#${id})`} />
      <path d={BRAND_CLOUD_LIP} className="sky-cloud-lip" fill="none" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

function Rain({ weather, width, height }: { weather: SkyWeather; width: number; height: number }) {
  const rain = RAIN[weather]
  if (weather === 'failed') {
    return (
      <svg className="sky-bolt" width="12" height="20" viewBox="0 0 14 22" style={{ left: width / 2 - 6 }} aria-hidden>
        <path d="M8 0 L1 12 H6 L4 22 L13 8 H8 L10 0Z" />
      </svg>
    )
  }
  if (!rain) return null
  const drops = Array.from({ length: rain.drops }, (_, index) => {
    const x = width * 0.22 + index * (width * 0.56 / Math.max(rain.drops - 1, 1))
    const style = {
      left: Math.round(x),
      '--fall': `${height - 8}px`,
      animationDuration: `${rain.seconds}s`,
      animationDelay: `${((index * rain.seconds) / rain.drops * 1.7) % rain.seconds}s`,
    } as CSSProperties
    return <span key={index} className={`sky-drop${weather === 'busy' ? ' heavy' : ''}`} style={style} />
  })
  return (
    <>
      {drops}
      <span className="sky-ripple" style={{ left: width / 2 - 28, top: height - 5 }} />
      <span className="sky-ripple late" style={{ left: width / 2 + 2, top: height - 5 }} />
    </>
  )
}

/** One cloud with its weather, name and grey line; an open decision adds its answers. */
function Lane({ cloud, size, small = false, onOpen, onAnswer }: {
  cloud: SkyCloud
  size: Sizes
  small?: boolean
  onOpen?: ((threadId: string) => void) | undefined
  onAnswer?: ((decisionId: string, choice: number) => void) | undefined
}) {
  const width = small ? size.small : size.cloud
  const rain = small ? (cloud.weather === 'failed' ? 22 : 8) : size.rain
  const name = `${cloud.label}, ${cloud.fresh ? 'just finished' : WEATHER_LABEL[cloud.weather].toLowerCase()}${cloud.helpers ? `, ${cloud.helpers} helper${cloud.helpers === 1 ? '' : 's'}` : ''}${cloud.line ? `: ${cloud.line}` : ''}`
  const body = (
    <>
      <span className="sky-cloud-box" style={{ height: Math.round(width * 46 / 54) }}>
        {cloud.weather === 'needs' && <span className="sky-glow" style={{ width: width * 1.4, height: width, left: `calc(50% - ${width * 0.7}px)`, top: -width * 0.1 }} />}
        {cloud.fresh && (
          <svg className="sky-arc" width={width + 20} height={Math.round(width * 0.6)} viewBox="0 0 100 50" style={{ left: `calc(50% - ${(width + 20) / 2}px)`, top: -width * 0.28 }} aria-hidden>
            <path d="M8 48 A42 42 0 0 1 92 48" fill="none" strokeWidth="3" strokeLinecap="round" />
          </svg>
        )}
        {cloud.weather === 'spawning' && [10, 24, 4].map((drift, index) => (
          <span key={index} className="sky-puff rising" style={{ left: `calc(50% + ${width * 0.3}px)`, top: width * 0.12, '--drift': `${drift}px`, animationDelay: `${index * 0.65}s` } as CSSProperties} />
        ))}
        {Array.from({ length: Math.min(cloud.helpers, 3) }, (_, index) => (
          <span key={index} className="sky-puff" style={{ left: `calc(50% + ${width * 0.46 + index * 4}px)`, top: width * 0.05 + index * 15, width: 11 - index * 2, height: 11 - index * 2, animationDelay: `${index * 0.8}s` }} />
        ))}
        <span className="sky-float"><Cloud width={width} /></span>
      </span>
      <span className="sky-rain" style={{ width, height: rain }}><Rain weather={cloud.weather} width={width} height={rain} /></span>
      <span className="sky-name">{cloud.label}</span>
      {cloud.line && <span className="sky-line">{cloud.line}</span>}
    </>
  )
  return (
    <div className={`sky-lane w-${cloud.weather}${small ? ' small' : ''}`}>
      {cloud.threadId && onOpen
        ? <button type="button" className="sky-open" aria-label={`Open thread ${name}`} title={cloud.line ?? cloud.label} onClick={() => cloud.threadId && onOpen(cloud.threadId)}>{body}</button>
        : <div className="sky-open" role="img" aria-label={name}>{body}</div>}
      {cloud.decision && onAnswer && (
        <div className="sky-answers" role="group" aria-label={`Answer: ${cloud.decision.question}`}>
          {cloud.decision.options.slice(0, 3).map((option, index) => (
            <button key={option.label} type="button" className="button secondary small" title={option.consequence}
              aria-label={`${option.label}${index === cloud.decision?.recommended ? ', recommended' : ''}. ${option.consequence}`}
              onClick={() => cloud.decision && onAnswer(cloud.decision.id, index)}>
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Stars and, in season, snow: night only (CSS shows them under the dark theme). Never a state. */
function Night({ width, height, snow }: { width: number; height: number; snow: boolean }) {
  const stars = useMemo(() => scatter(36, 4), [])
  const flakes = useMemo(() => scatter(28, 9), [])
  return (
    <span className="sky-night" aria-hidden>
      {stars.map(([x, y, z], index) => <span key={index} className="sky-star" style={{ left: x * width, top: y * height, animationDelay: `${z * 3}s` }} />)}
      {snow && flakes.map(([x, y, z], index) => (
        <span key={index} className="sky-flake" style={{ left: x * width, width: 2 + Math.round(z * 2), height: 2 + Math.round(z * 2), '--sway': `${Math.round((y - 0.5) * 60)}px`, '--depth': `${height + 20}px`, animationDuration: `${9 + z * 7}s`, animationDelay: `-${y * 14}s` } as CSSProperties} />
      ))}
    </span>
  )
}

/** A fixed scatter of points in the unit square, the same on every render. */
function scatter(count: number, seed: number): Array<[number, number, number]> {
  let value = seed
  const next = () => {
    value = (value * 16807) % 2147483647
    return value / 2147483647
  }
  return Array.from({ length: count }, () => [next(), next(), next()])
}

/**
 * The sky itself: the coordinator on top, its threads in one row of lanes under it with the
 * winds between them, and what ended today in a smaller row below.
 */
export function SkyScene({ sky, compact = false, onOpenThread, onAnswer, label }: {
  sky: Sky
  compact?: boolean
  onOpenThread?: ((threadId: string) => void) | undefined
  onAnswer?: ((decisionId: string, choice: number) => void) | undefined
  label: string
}) {
  const size = compact ? COMPACT : FULL
  const scene = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const element = scene.current
    if (!element) return
    const read = () => setBox(current => (current.width === element.clientWidth && current.height === element.clientHeight ? current : { width: element.clientWidth, height: element.clientHeight }))
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const snowing = useSnowing()
  const width = box.width
  const columns = Math.max(1, Math.min(sky.lanes.length, Math.floor((width - 16) / size.narrow) || 1))
  const lane = Math.min(size.lane, (width - 16) / columns)
  // Where each lane in the first row stands, for the winds from the coordinator.
  const top = size.head + size.gap
  const winds = sky.lanes.slice(0, columns).map((cloud, index) => {
    const x = width / 2 + (index - (columns - 1) / 2) * lane
    const cx = width / 2
    const path = `M ${Math.round(cx + (x - cx) * 0.1)} ${size.head - 6} C ${Math.round(cx + (x - cx) * 0.4)} ${size.head + size.gap * 0.45}, ${Math.round(x)} ${size.head + size.gap * 0.35}, ${Math.round(x)} ${top - 4}`
    return { id: cloud.id, path }
  })
  const windOf = new Map(winds.map(wind => [wind.id, wind.path]))
  const coordinator: SkyCloud = { id: 'coordinator', label: sky.coordinator.label, line: sky.coordinator.line, weather: sky.coordinator.weather === 'needs' ? 'needs' : 'thinking', helpers: 0, fresh: false, decision: sky.coordinator.decision }
  return (
    <div ref={scene} className={`sky-scene${compact ? ' compact' : ''}`} role="group" aria-label={label}>
      {width > 0 && <Night width={width} height={box.height} snow={snowing} />}
      {width > 0 && (
        <svg className="sky-winds" width={width} height={top} aria-hidden>
          {winds.map(wind => <path key={wind.id} d={wind.path} />)}
        </svg>
      )}
      {sky.drops.map(drop => <Drop key={drop.id} drop={drop} path={windOf.get(drop.threadId)} />)}
      <div className="sky-head" style={{ height: size.head }}>
        <div className={`sky-lane coordinator w-${coordinator.weather}`}>
          <div className="sky-open" role="img" aria-label={`Coordinator: ${sky.coordinator.line}`}>
            <span className="sky-cloud-box" style={{ height: Math.round(size.coordinator * 46 / 54) }}>
              {coordinator.weather === 'needs' && <span className="sky-glow" style={{ width: size.coordinator * 1.4, height: size.coordinator, left: `calc(50% - ${size.coordinator * 0.7}px)`, top: -size.coordinator * 0.1 }} />}
              <span className="sky-float"><Cloud width={size.coordinator} ink /></span>
            </span>
            <span className="sky-name">{sky.coordinator.label}</span>
            <span className="sky-line">{sky.coordinator.line}</span>
          </div>
          {coordinator.decision && onAnswer && (
            <div className="sky-answers" role="group" aria-label={`Answer: ${coordinator.decision.question}`}>
              {coordinator.decision.options.slice(0, 3).map((option, index) => (
                <button key={option.label} type="button" className="button secondary small" title={option.consequence} aria-label={`${option.label}. ${option.consequence}`}
                  onClick={() => coordinator.decision && onAnswer(coordinator.decision.id, index)}>{option.label}</button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="sky-lanes" style={{ marginTop: size.gap, gridTemplateColumns: `repeat(${columns}, ${Math.floor(lane)}px)` }}>
        {sky.lanes.map(cloud => <Lane key={cloud.id} cloud={cloud} size={size} onOpen={onOpenThread} onAnswer={onAnswer} />)}
      </div>
      {sky.lanes.length === 0 && <p className="sky-calm">{sky.earlier.length ? 'Nothing running now.' : 'A clear sky. Ask in the chat and each task becomes a cloud here.'}</p>}
      {sky.earlier.length > 0 && (
        <section className="sky-earlier" aria-label="Earlier today">
          <h3 className="sky-earlier-head">Earlier today</h3>
          <div className="sky-earlier-row">
            {sky.earlier.map(cloud => <Lane key={cloud.id} cloud={cloud} size={size} small onOpen={onOpenThread} />)}
          </div>
        </section>
      )}
    </div>
  )
}

/** A message riding the wind: down to the thread or up to the coordinator, then gone. */
function Drop({ drop, path }: { drop: SkyDrop; path: string | undefined }) {
  if (!path) return null
  return <span className={`sky-message${drop.down ? '' : ' up'}`} style={{ offsetPath: `path('${path}')` }} aria-hidden />
}

/** The live clock, read once a second while the sky is on screen. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    return () => clearInterval(timer)
  }, [running])
  return now
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

/**
 * The Sky tab (docs/design/app.md, "Sky"): the replay row, the sky, and what fell today. The
 * replay steps through today's moments; Live returns to now.
 */
export function SkyPanel({ state, visible = true, onOpenThread, onAnswer, onOpenArtifact, onOpenFull }: {
  state: ProjectState
  visible?: boolean
  onOpenThread: (threadId: string) => void
  onAnswer: (decisionId: string, choice: number) => void
  onOpenArtifact?: ((artifact: ArtifactFact) => void) | undefined
  onOpenFull?: (() => void) | undefined
}) {
  const now = useNow(visible)
  const moments = useMemo(() => skyMoments(state, now), [state, now])
  // undefined: live. Otherwise the index of the replayed moment.
  const [step, setStep] = useState<number | undefined>(undefined)
  const [playing, setPlaying] = useState(false)
  const index = step === undefined ? moments.length : Math.min(step, moments.length)
  const live = index >= moments.length
  const at = live ? undefined : moments[index]
  const sky = useMemo(() => projectSky(state, now, at), [state, now, at])

  useEffect(() => {
    if (!playing) return
    const timer = setInterval(() => {
      setStep(current => {
        const next = (current ?? moments.length) + 1
        if (next >= moments.length) {
          setPlaying(false)
          return undefined
        }
        return next
      })
    }, PLAY_STEP_MS)
    return () => clearInterval(timer)
  }, [playing, moments.length])

  const play = () => {
    if (playing) {
      setPlaying(false)
      return
    }
    if (live) setStep(0)
    setPlaying(true)
  }
  const replayed = at !== undefined ? clock(at) : undefined
  return (
    <div className="wb-view sky-view" aria-label="Sky">
      <div className="sky-replay">
        <button type="button" className="icon-button small" aria-label="Step back" title="Step back" disabled={index === 0 || moments.length === 0}
          onClick={() => { setPlaying(false); setStep(Math.max(0, index - 1)) }}>
          <ChevronLeft size={16} />
        </button>
        <button type="button" className="sky-play" aria-label={playing ? 'Pause replay' : 'Replay today'} title={playing ? 'Pause' : 'Replay today'} disabled={moments.length === 0} onClick={play}>
          {playing ? <Pause size={12} /> : <Play size={12} />}
        </button>
        <input type="range" className="sky-scrub" min={0} max={moments.length} step={1} value={index}
          aria-label="Replay today" aria-valuetext={replayed ?? 'Live'} disabled={moments.length === 0}
          onChange={event => {
            setPlaying(false)
            const value = Number(event.currentTarget.value)
            setStep(value >= moments.length ? undefined : value)
          }} />
        {live
          ? <span className="sky-live"><span className="signal signal-working" aria-hidden><span className="signal-dot" /></span>Live</span>
          : <button type="button" className="text-button sky-live" aria-label={`Showing ${replayed ?? ''}. Back to live`} onClick={() => { setPlaying(false); setStep(undefined) }}>{replayed} · Live</button>}
        {onOpenFull && <button type="button" className="text-button" title="Watch every project's sky at once" onClick={onOpenFull}>All skies</button>}
      </div>
      <div className="wb-scroll sky-scroll">
        <SkyScene sky={sky} onOpenThread={onOpenThread} onAnswer={live ? onAnswer : undefined} label={`Project sky: ${skySummary(sky)}`} />
        {live && sky.made.length > 0 && <MadeToday made={sky.made} onOpenArtifact={onOpenArtifact} />}
      </div>
    </div>
  )
}

function MadeToday({ made, onOpenArtifact }: { made: SkyMade[]; onOpenArtifact?: ((artifact: ArtifactFact) => void) | undefined }) {
  const tile = (item: SkyMade): ReactNode => {
    const words = <><span className="sky-made-title">{item.title}</span><span className="sky-made-line">{item.line}</span></>
    if (item.artifact && onOpenArtifact) {
      const artifact = item.artifact
      return <button key={item.id} type="button" className="sky-made-tile" aria-label={`Open ${item.title}, ${item.line}`} onClick={() => onOpenArtifact(artifact)}>{words}</button>
    }
    if (item.uri) return <a key={item.id} className="sky-made-tile" href={item.uri} target="_blank" rel="noreferrer" aria-label={`${item.title}, ${item.line}`}>{words}</a>
    return <span key={item.id} className="sky-made-tile">{words}</span>
  }
  return (
    <section className="sky-made" aria-label="Made today">
      <h3 className="sky-made-head">Made today</h3>
      <div className="sky-made-row">{made.map(tile)}</div>
    </section>
  )
}
