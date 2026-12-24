import { useEffect, useId, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { BRAND_CLOUD, BRAND_CLOUD_LIP } from '../../lib/avatar'
import { shortTime } from '../../lib/work-items'
import type { ProjectState } from '../../lib/project-model'
import type { ArtifactFact } from '../../lib/project-types'
import { projectSky, skySummary, WEATHER_LABEL, type Sky, type SkyCloud, type SkyDrop, type SkyMade, type SkyWeather } from '../../lib/sky'
import { useSnowing } from '../Snowfall'

/** How often the live sky reads the clock: drops land, arcs fade, "today" rolls over. */
const TICK_MS = 1000
/** The cloud at the front of a row, and the ink one on the coordinator's row. */
const CLOUD = 28
const INK_CLOUD = 34

/** The rain each weather lets fall under its cloud: how many drops and how fast. */
const RAIN: Partial<Record<SkyWeather, { drops: number; seconds: number }>> = {
  working: { drops: 2, seconds: 1.1 },
  spawning: { drops: 2, seconds: 1.1 },
  busy: { drops: 3, seconds: 0.75 },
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
      <path d={BRAND_CLOUD_LIP} className="sky-cloud-lip" fill="none" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

/**
 * A row's mark: its cloud with its weather. Rain falls under a working cloud, puffs sit beside one
 * with helpers, a needs-you cloud glows rust, a fresh one has a green arc, a failed one a bolt,
 * and a message in flight is a dot dropping into (or rising out of) it.
 */
function WeatherMark({ weather, fresh, helpers, drop, ink = false }: { weather: SkyWeather; fresh: boolean; helpers: number; drop?: SkyDrop | undefined; ink?: boolean }) {
  const width = ink ? INK_CLOUD : CLOUD
  const rain = RAIN[weather]
  return (
    <span className={`sky-mark w-${weather}${ink ? ' ink' : ''}`} aria-hidden>
      {weather === 'needs' && <span className="sky-glow" />}
      {fresh && (
        <svg className="sky-arc" width={width + 10} height={Math.round(width * 0.6)} viewBox="0 0 100 50">
          <path d="M8 48 A42 42 0 0 1 92 48" fill="none" strokeWidth="5" strokeLinecap="round" />
        </svg>
      )}
      <span className="sky-float"><Cloud width={width} ink={ink} /></span>
      {rain && Array.from({ length: rain.drops }, (_, index) => (
        <span key={index} className="sky-drop" style={{ left: `${30 + index * (40 / Math.max(rain.drops - 1, 1))}%`, animationDuration: `${rain.seconds}s`, animationDelay: `${(index * rain.seconds) / rain.drops}s` }} />
      ))}
      {weather === 'failed' && (
        <svg className="sky-bolt" width="8" height="13" viewBox="0 0 14 22"><path d="M8 0 L1 12 H6 L4 22 L13 8 H8 L10 0Z" /></svg>
      )}
      {weather === 'spawning' && [4, 9].map((drift, index) => (
        <span key={index} className="sky-puff rising" style={{ '--drift': `${drift}px`, animationDelay: `${index * 0.8}s` } as CSSProperties} />
      ))}
      {Array.from({ length: Math.min(helpers, 2) }, (_, index) => (
        <span key={index} className={`sky-puff helper h${index}`} />
      ))}
      {drop && <span key={drop.id} className={`sky-message${drop.down ? '' : ' up'}`} />}
    </span>
  )
}

/** One line of the sky: the cloud, the name with its time, one grey line, and answers when it needs you. */
function SkyRow({ cloud, drop, small = false, onOpen, onAnswer }: {
  cloud: SkyCloud
  drop?: SkyDrop | undefined
  small?: boolean
  onOpen?: ((threadId: string) => void) | undefined
  onAnswer?: ((decisionId: string, choice: number) => void) | undefined
}) {
  const state = cloud.fresh ? 'just finished' : WEATHER_LABEL[cloud.weather].toLowerCase()
  const name = `${cloud.label}, ${state}${cloud.helpers ? `, ${cloud.helpers} helper${cloud.helpers === 1 ? '' : 's'}` : ''}${cloud.line ? `: ${cloud.line}` : ''}`
  const words = (
    <>
      <WeatherMark weather={cloud.weather} fresh={cloud.fresh} helpers={cloud.helpers} drop={drop} />
      <span className="sky-row-text">
        <span className="sky-row-head">
          <span className="sky-name">{cloud.label}</span>
          {cloud.weather !== 'needs' && <span className="sky-time">{cloud.weather === 'queued' ? '' : shortTime(cloud.at)}</span>}
        </span>
        {cloud.line && <span className="sky-line">{cloud.line}</span>}
      </span>
    </>
  )
  return (
    <div className={`sky-row w-${cloud.weather}${small ? ' small' : ''}`}>
      {cloud.threadId && onOpen
        ? <button type="button" className="sky-open" aria-label={`Open thread ${name}`} onClick={() => cloud.threadId && onOpen(cloud.threadId)}>{words}</button>
        : <div className="sky-open" role="img" aria-label={name}>{words}</div>}
      {cloud.decision && onAnswer && <Answers decision={cloud.decision} onAnswer={onAnswer} />}
    </div>
  )
}

function Answers({ decision, onAnswer }: { decision: NonNullable<SkyCloud['decision']>; onAnswer: (decisionId: string, choice: number) => void }) {
  return (
    <div className="sky-answers" role="group" aria-label={`Answer: ${decision.question}`}>
      {decision.options.slice(0, 3).map((option, index) => (
        <button key={option.label} type="button" className="button secondary small" title={option.consequence}
          aria-label={`${option.label}${index === decision.recommended ? ', recommended' : ''}. ${option.consequence}`}
          onClick={() => onAnswer(decision.id, index)}>
          {option.label}
        </button>
      ))}
    </div>
  )
}

/** Stars and, in season, snow: night only (CSS shows them under the dark theme). Never a state. */
function Night({ snow }: { snow: boolean }) {
  const stars = useMemo(() => scatter(22, 4), [])
  const flakes = useMemo(() => scatter(16, 9), [])
  return (
    <span className="sky-night" aria-hidden>
      {stars.map(([x, y, z], index) => <span key={index} className="sky-star" style={{ left: `${x * 100}%`, top: `${y * 100}%`, animationDelay: `${z * 3}s` }} />)}
      {snow && flakes.map(([x, y, z], index) => (
        <span key={index} className="sky-flake" style={{ left: `${x * 100}%`, width: 2 + Math.round(z * 2), height: 2 + Math.round(z * 2), '--sway': `${Math.round((y - 0.5) * 40)}px`, animationDuration: `${10 + z * 8}s`, animationDelay: `-${y * 16}s` } as CSSProperties} />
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
 * The sky as text (docs/design/app.md, "Sky"): the coordinator's line on top, then one row per
 * thread, each led by its cloud, and what ended today under "Earlier today".
 */
export function SkyList({ sky, compact = false, onOpenThread, onAnswer, label }: {
  sky: Sky
  compact?: boolean
  onOpenThread?: ((threadId: string) => void) | undefined
  onAnswer?: ((decisionId: string, choice: number) => void) | undefined
  label: string
}) {
  const snowing = useSnowing()
  const drops = new Map(sky.drops.map(drop => [drop.threadId, drop]))
  const coordinator = sky.coordinator
  return (
    <div className={`sky-list${compact ? ' compact' : ''}`} role="group" aria-label={label}>
      <Night snow={snowing} />
      <div className={`sky-row coordinator w-${coordinator.weather === 'needs' ? 'needs' : 'idle'}`}>
        <div className="sky-open" role="img" aria-label={`Coordinator: ${coordinator.line}`}>
          <WeatherMark weather={coordinator.weather === 'needs' ? 'needs' : 'idle'} fresh={false} helpers={0} ink />
          <span className="sky-row-text">
            <span className="sky-row-head"><span className="sky-name">{coordinator.label}</span></span>
            <span className="sky-line">{coordinator.line}</span>
          </span>
        </div>
        {coordinator.decision && onAnswer && <Answers decision={coordinator.decision} onAnswer={onAnswer} />}
      </div>
      {sky.lanes.length > 0 && (
        <div className="sky-rows" aria-label="Now">
          {sky.lanes.map(cloud => <SkyRow key={cloud.id} cloud={cloud} drop={drops.get(cloud.id)} onOpen={onOpenThread} onAnswer={onAnswer} />)}
        </div>
      )}
      {sky.lanes.length === 0 && !compact && <p className="sky-calm">{sky.earlier.length ? 'Nothing running now.' : 'A clear sky. Ask in the chat and each task becomes a cloud here.'}</p>}
      {sky.earlier.length > 0 && (
        <section className="sky-earlier" aria-label="Earlier today">
          <h3 className="sky-earlier-head">Earlier today</h3>
          <div className="sky-rows">
            {sky.earlier.map(cloud => <SkyRow key={cloud.id} cloud={cloud} small onOpen={onOpenThread} />)}
          </div>
        </section>
      )}
    </div>
  )
}

/** The live clock, read once a second while the sky is on screen and the tab is visible. */
function useNow(running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    let timer: ReturnType<typeof setInterval> | undefined
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const start = () => {
      stop()
      if (document.hidden) return
      setNow(Date.now())
      timer = setInterval(() => setNow(Date.now()), TICK_MS)
    }
    start()
    document.addEventListener('visibilitychange', start)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', start)
    }
  }, [running])
  return now
}

/**
 * The Sky tab (docs/design/app.md, "Sky"): the project's threads as lines of text, each led by
 * its cloud, then what fell today.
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
  const sky = useMemo(() => projectSky(state, now), [state, now])
  return (
    <div className="wb-view sky-view" aria-label="Sky">
      <div className="wb-card wb-flow wb-scroll sky-scroll">
        <header className="sky-head">
          <h2 className="sky-title">{state.project.name}</h2>
          <span className="sky-summary">{skySummary(sky)}</span>
          {onOpenFull && <button type="button" className="text-button sky-all" title="Watch every project's sky at once" onClick={onOpenFull}>All skies</button>}
        </header>
        <SkyList sky={sky} onOpenThread={onOpenThread} onAnswer={onAnswer} label={`Project sky: ${skySummary(sky)}`} />
        {sky.made.length > 0 && <MadeToday made={sky.made} onOpenArtifact={onOpenArtifact} />}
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
