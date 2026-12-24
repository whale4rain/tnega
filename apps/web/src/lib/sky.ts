/**
 * A project as a sky (docs/design/app.md, "Sky"). The coordinator is the ink cloud; each thread
 * the coordinator started is a soft cloud under it, and what the thread does is its weather. This
 * module turns a project's state into that picture, at the present or at any past moment of the
 * day for the replay row. It reads Thread records, envelopes and decisions only, never model text.
 */
import {
  plainPreview,
  startOfDay,
  threadActivity,
  threadState,
  type ProjectState,
} from './project-model'
import type { ArtifactFact, BoxEnvelope, ThreadRecord, UserDecision } from './project-types'

/**
 * One meaning each: `thinking` floats with no rain, `working` rains lightly, `busy` rains harder
 * with helper puffs beside it, `spawning` lets puffs rise (a helper is starting), `needs` turns
 * the cloud warm rust, `done` is pale (with a green arc while `fresh`), `failed` is dark with a
 * small bolt, `queued` is faint and still, `idle` is pale with nothing pending.
 */
export type SkyWeather = 'thinking' | 'working' | 'busy' | 'spawning' | 'needs' | 'done' | 'failed' | 'queued' | 'idle'

export interface SkyCloud {
  /** The thread's id, or `routine:<id>` for a routine waiting for its next run. */
  id: string
  label: string
  /** One grey line: the step it is on, what it waits for, or how it ended. */
  line?: string | undefined
  weather: SkyWeather
  /** Helpers (child threads) running under it. */
  helpers: number
  /** Finished in the last few minutes: the green arc shows. */
  fresh: boolean
  /** The open decision it waits on, whose options the Sky offers as its one action row. */
  decision?: UserDecision | undefined
  /** The thread to open, when the cloud is one. */
  threadId?: string | undefined
}

/** A message riding the wind between the coordinator and a thread. */
export interface SkyDrop {
  id: string
  threadId: string
  /** True from the coordinator down to the thread, false from the thread up. */
  down: boolean
  at: number
}

export interface SkyMade {
  id: string
  title: string
  line: string
  artifact?: ArtifactFact | undefined
  uri?: string | undefined
}

export interface Sky {
  coordinator: { label: string; line: string; weather: 'thinking' | 'working' | 'needs' | 'idle'; decision?: UserDecision | undefined }
  /** Threads at work or waiting on you: the row under the coordinator. */
  lanes: SkyCloud[]
  /** Finished, failed and queued work from today: the smaller row below. */
  earlier: SkyCloud[]
  /** Messages travelling now (or at the replayed moment). */
  drops: SkyDrop[]
  counts: { needs: number; working: number; failed: number }
  /** What fell today: pull requests and artifacts. */
  made: SkyMade[]
}

/** A finished thread keeps its green arc this long. */
export const FRESH_MS = 10 * 60_000
/** A message rides the wind this long after it was sent. */
export const DROP_MS = 6_000
/** A helper that started this recently is still a rising puff. */
const SPAWN_MS = 15_000
const EARLIER_LIMIT = 6

const LANE_ORDER: Record<SkyWeather, number> = { needs: 0, busy: 1, spawning: 1, working: 1, thinking: 1, failed: 2, done: 3, idle: 3, queued: 4 }

function isLane(weather: SkyWeather): boolean {
  return weather === 'needs' || weather === 'busy' || weather === 'spawning' || weather === 'working' || weather === 'thinking'
}

/** The threads the coordinator started itself: one cloud each. Deeper threads are their helpers. */
export function skyThreads(state: ProjectState): ThreadRecord[] {
  return Object.values(state.threads)
    .filter(thread => thread.id !== state.coordinatorId && (thread.parentId === undefined || thread.parentId === state.coordinatorId))
    .sort((a, b) => a.createdAt - b.createdAt)
}

/** Every thread under `id`, at any depth. */
function descendants(state: ProjectState, id: string): ThreadRecord[] {
  const all = Object.values(state.threads)
  const found: ThreadRecord[] = []
  const queue = [id]
  while (queue.length) {
    const parent = queue.shift()
    for (const child of all) {
      if (child.parentId === parent && child.id !== id && !found.includes(child)) {
        found.push(child)
        queue.push(child.id)
      }
    }
  }
  return found
}

/** The last report a thread sent the coordinator at or before `at`. */
function reportAt(state: ProjectState, threadId: string, at: number): BoxEnvelope | undefined {
  let found: BoxEnvelope | undefined
  for (const report of state.reports) {
    if (report.createdAt > at) break
    if (report.sender.kind === 'agent' && report.sender.id === threadId) found = report
  }
  return found
}

const REPORT_WEATHER: Partial<Record<BoxEnvelope['kind'], SkyWeather>> = {
  request: 'needs',
  blocked: 'needs',
  complete: 'done',
  failed: 'failed',
}

function liveCloud(state: ProjectState, thread: ThreadRecord, now: number): SkyCloud {
  const current = threadState(state, thread)
  const decision = state.decisions.find(item => item.threadId === thread.id)
  const helpers = descendants(state, thread.id).filter(child => threadState(state, child) === 'working')
  const base = { id: thread.id, label: thread.label, threadId: thread.id, helpers: helpers.length, fresh: false, line: threadActivity(state, thread) }
  if (decision) return { ...base, weather: 'needs', decision, line: plainPreview(decision.question, 80) }
  if (current === 'waiting' || current === 'blocked') return { ...base, weather: 'needs' }
  if (current === 'failed') return { ...base, weather: 'failed', line: base.line ? `Failed · ${base.line}` : 'Failed' }
  if (current === 'working') {
    const weather: SkyWeather = helpers.some(child => now - child.createdAt < SPAWN_MS) ? 'spawning'
      : helpers.length > 0 ? 'busy'
      : !state.activity[thread.id] && !thread.checklist?.some(item => item.status === 'active') ? 'thinking'
      : 'working'
    return { ...base, weather }
  }
  const finished = current === 'done' || current === 'resolved'
  return { ...base, weather: finished ? 'done' : 'idle', fresh: finished && now - thread.updatedAt < FRESH_MS, line: finished ? doneLine(state, thread) : base.line }
}

function doneLine(state: ProjectState, thread: ThreadRecord): string {
  const pull = state.resources.find(resource => resource.author === thread.id && resource.data.git?.kind === 'pull-request' && resource.data.git.number !== undefined)
  return pull?.data.git?.number !== undefined ? `Done · PR #${pull.data.git.number}` : 'Done'
}

/** A thread as it stood at `at`, from what it had reported by then. */
function pastCloud(state: ProjectState, thread: ThreadRecord, at: number): SkyCloud {
  const report = reportAt(state, thread.id, at)
  const weather = (report && REPORT_WEATHER[report.kind]) ?? 'working'
  const helpers = descendants(state, thread.id).filter(child => child.createdAt <= at && child.updatedAt > at).length
  const line = report?.text.trim() ? plainPreview(report.text, 80) : plainPreview(thread.goal, 80)
  return {
    id: thread.id,
    label: thread.label,
    threadId: thread.id,
    helpers,
    fresh: weather === 'done' && report !== undefined && at - report.createdAt < FRESH_MS,
    line,
    weather: weather === 'working' && helpers > 0 ? 'busy' : weather,
  }
}

function isBetween(envelope: BoxEnvelope, coordinatorId: string, threadIds: ReadonlySet<string>): SkyDrop | undefined {
  const from = envelope.sender.kind === 'agent' ? envelope.sender.id : undefined
  if (from === coordinatorId) {
    const to = envelope.recipients.find(recipient => recipient.kind === 'agent' && threadIds.has(recipient.id))
    return to ? { id: envelope.messageId, threadId: to.id, down: true, at: envelope.createdAt } : undefined
  }
  if (from && threadIds.has(from) && envelope.recipients.some(recipient => recipient.kind === 'agent' && recipient.id === coordinatorId)) {
    return { id: envelope.messageId, threadId: from, down: false, at: envelope.createdAt }
  }
  return undefined
}

/** Messages between the coordinator and its threads, oldest first. */
export function skyMessages(state: ProjectState): SkyDrop[] {
  const ids = new Set(skyThreads(state).map(thread => thread.id))
  const drops: SkyDrop[] = []
  for (const envelope of Object.values(state.envelopes)) {
    const drop = isBetween(envelope, state.coordinatorId, ids)
    if (drop) drops.push(drop)
  }
  return drops.sort((a, b) => a.at - b.at)
}

function routineTime(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  if (startOfDay(at) === startOfDay(now)) return new Date(at).getHours() >= 18 ? `Tonight ${time}` : `Today ${time}`
  return `${new Date(at).toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
}

/**
 * The sky now (`at` omitted) or as it stood at `at`. `now` is the clock the live view reads, for
 * "today", fresh arcs and drops in flight.
 */
export function projectSky(state: ProjectState, now: number, at?: number): Sky {
  const live = at === undefined || at >= now
  const moment = live ? now : at
  const threads = skyThreads(state).filter(thread => thread.createdAt <= moment)
  const clouds = threads.map(thread => (live || moment >= thread.updatedAt ? liveCloud(state, thread, now) : pastCloud(state, thread, moment)))
  const order = (a: SkyCloud, b: SkyCloud) => LANE_ORDER[a.weather] - LANE_ORDER[b.weather]
  const lanes = clouds.filter(cloud => isLane(cloud.weather)).sort(order)
  const today = startOfDay(moment)
  const updated = new Map(threads.map(thread => [thread.id, thread.updatedAt]))
  const finished = clouds
    .filter(cloud => !isLane(cloud.weather) && (updated.get(cloud.id) ?? 0) >= today)
    .sort((a, b) => (updated.get(b.id) ?? 0) - (updated.get(a.id) ?? 0))
  const queued: SkyCloud[] = live
    ? state.routines
      .filter(routine => routine.data.enabled && routine.data.nextRunAt > now && routine.data.nextRunAt - now < 86_400_000)
      .sort((a, b) => a.data.nextRunAt - b.data.nextRunAt)
      .map(routine => ({ id: `routine:${routine.id}`, label: routine.data.title, line: routineTime(routine.data.nextRunAt, now), weather: 'queued' as const, helpers: 0, fresh: false }))
    : []
  const earlier = [...finished, ...queued].slice(0, EARLIER_LIMIT)
  const laneIds = new Set(lanes.map(cloud => cloud.id))
  const drops = skyMessages(state).filter(drop => laneIds.has(drop.threadId) && drop.at <= moment && moment - drop.at < DROP_MS)
  const coordinatorDecision = live ? state.decisions.find(decision => !decision.threadId || !threads.some(thread => thread.id === decision.threadId)) : undefined
  const coordinatorThread = state.threads[state.coordinatorId]
  const coordinatorRunning = live ? Boolean(state.running[state.coordinatorId]) : false
  const tasks = (n: number) => `${n} task${n === 1 ? '' : 's'}`
  const coordinatorLine = coordinatorDecision ? plainPreview(coordinatorDecision.question, 80)
    : coordinatorRunning ? state.activity[state.coordinatorId] ?? (lanes.length ? `Routing ${tasks(lanes.length)}` : 'Thinking')
    : lanes.length ? `Watching ${tasks(lanes.length)}` : 'All clear'
  const made: SkyMade[] = []
  if (live) {
    for (const resource of state.resources) {
      const git = resource.data.git
      if (git?.kind !== 'pull-request' || resource.updatedAt < today) continue
      const author = state.threads[resource.author]?.label
      made.push({ id: resource.id, title: git.number !== undefined ? `PR #${git.number}` : resource.data.title, line: author ?? 'Pull request', uri: resource.data.uri })
    }
    for (const artifact of state.artifacts) {
      if (artifact.createdAt < today) continue
      made.push({ id: artifact.id, title: artifact.data.title, line: state.threads[artifact.author]?.label ?? 'Artifact', artifact })
    }
  }
  return {
    coordinator: {
      label: 'Coordinator',
      line: coordinatorLine,
      weather: coordinatorDecision ? 'needs' : coordinatorRunning ? (state.activity[state.coordinatorId] ? 'working' : 'thinking') : coordinatorThread?.state === 'working' && live ? 'working' : 'idle',
      decision: coordinatorDecision,
    },
    lanes,
    earlier,
    drops,
    counts: {
      needs: lanes.filter(cloud => cloud.weather === 'needs').length + (coordinatorDecision ? 1 : 0),
      working: lanes.filter(cloud => cloud.weather !== 'needs').length,
      failed: earlier.filter(cloud => cloud.weather === 'failed').length,
    },
    made,
  }
}

/**
 * The moments the replay row steps through, oldest first: a thread starting, a message on the
 * wind, a thread settling. Only today's, and at most `limit` of the latest.
 */
export function skyMoments(state: ProjectState, now: number, limit = 120): number[] {
  const today = startOfDay(now)
  const times = new Set<number>()
  for (const thread of skyThreads(state)) {
    times.add(thread.createdAt)
    times.add(thread.updatedAt)
  }
  for (const drop of skyMessages(state)) times.add(drop.at)
  return [...times].filter(at => at >= today && at <= now).sort((a, b) => a - b).slice(-limit)
}

/** "1 needs you · 3 working", or "all clear": a sky's summary in words. */
export function skySummary(sky: Sky): string {
  const parts: string[] = []
  if (sky.counts.needs) parts.push(`${sky.counts.needs} need${sky.counts.needs === 1 ? 's' : ''} you`)
  if (sky.counts.failed) parts.push(`${sky.counts.failed} failed`)
  if (sky.counts.working) parts.push(`${sky.counts.working} working`)
  return parts.length ? parts.join(' · ') : 'all clear'
}

/** What a weather means, in words, for a cloud's accessible name. */
export const WEATHER_LABEL: Record<SkyWeather, string> = {
  thinking: 'Thinking',
  working: 'Working',
  busy: 'Working with helpers',
  spawning: 'Starting a helper',
  needs: 'Needs you',
  done: 'Done',
  failed: 'Failed',
  queued: 'Queued',
  idle: 'Idle',
}
