import type { DeskPolicy, DeskTopicView, DeskWorkView } from '@tnega/client/desk'
import { deskWorkTouched } from '@tnega/client/desk'

/**
 * The Desk screen's view model: which page the URL names, which lane a Work
 * sits in, and the one-line words each row shows. Pure, so it is tested
 * without a page.
 */

export type DeskPage = 'today' | 'work' | 'forecast' | 'sources' | 'rules'

export interface DeskRoute {
  page: DeskPage
  /** On the work page: the Work that is open. */
  workId?: string
}

export const DESK_PAGES: readonly DeskPage[] = ['today', 'work', 'forecast', 'sources', 'rules']

/** `#desk`, `#desk/work`, `#desk/work/<id>`, `#desk/forecast`…; anything else is not the Desk. */
export function deskRouteFromHash(hash: string): DeskRoute | undefined {
  const match = /^#\/?desk(?:\/([a-z]+)(?:\/([\w-]+))?)?\/?$/.exec(hash)
  if (!match) return undefined
  const page = match[1] ?? 'today'
  if (!DESK_PAGES.some(entry => entry === page)) return undefined
  const known = DESK_PAGES.find(entry => entry === page) ?? 'today'
  if (match[2] && known !== 'work') return undefined
  return { page: known, ...(match[2] ? { workId: match[2] } : {}) }
}

export function deskHash(route: DeskRoute): string {
  if (route.page === 'today') return '#desk'
  return route.workId ? `#desk/${route.page}/${route.workId}` : `#desk/${route.page}`
}

/** The status light: snow (your answer), thunderstorm (failed), rain (working), rainbow (ready), clear. */
export type DeskLight = 'warn' | 'err' | 'work' | 'ok' | 'idle'

/** The lanes of Today and the Work list, in the order they are shown. */
export type DeskLane = 'needs' | 'working' | 'ready' | 'others' | 'done'

export const DESK_LANES: readonly DeskLane[] = ['needs', 'working', 'ready', 'others', 'done']

export const LANE_TITLE: Record<DeskLane, string> = {
  needs: 'Needs you',
  working: 'Working',
  ready: 'Ready',
  others: 'Waiting on others',
  done: 'Done',
}

export function laneOf(view: DeskWorkView): DeskLane {
  switch (view.stage) {
    case 'you.answer':
    case 'you.blocked':
    case 'you.failed':
    case 'you.delivery':
      return 'needs'
    case 'you.review':
      return 'ready'
    case 'tnega.queued':
    case 'tnega.working':
      return 'working'
    case 'others':
      return 'others'
    case 'ended':
      return 'done'
  }
}

export function lightOf(view: DeskWorkView): DeskLight {
  switch (view.stage) {
    case 'you.answer':
      return 'warn'
    case 'you.blocked':
    case 'you.failed':
    case 'you.delivery':
      return 'err'
    case 'tnega.queued':
    case 'tnega.working':
      return 'work'
    case 'you.review':
      return 'ok'
    case 'ended':
      return view.work.ended?.outcome === 'merged' || view.work.ended?.outcome === 'completed' ? 'ok' : 'idle'
    case 'others':
      return 'idle'
  }
}

/** The words next to a light, for a Work's page and screen readers. */
export function stageLabel(view: DeskWorkView): string {
  switch (view.stage) {
    case 'you.answer': return 'Needs your answer'
    case 'you.blocked': return 'Blocked'
    case 'you.failed': return 'Failed'
    case 'you.delivery': return 'Could not reach its thread'
    case 'you.review': return 'Ready to look at'
    case 'tnega.queued': return 'Starting'
    case 'tnega.working': return 'Working'
    case 'others': return 'Waiting on others'
    case 'ended': return endedLabel(view)
  }
}

function endedLabel(view: DeskWorkView): string {
  switch (view.work.ended?.outcome) {
    case 'merged': return 'Merged'
    case 'closed': return 'Closed'
    case 'dropped': return 'Dropped'
    case 'stopped': return 'Stopped'
    default: return 'Done'
  }
}

/** One line under the title: the question, else the latest report, else what is happening. */
export function rowLine(view: DeskWorkView): string {
  const work = view.work
  if (work.ask) return work.ask.question
  if (work.delivery) return `Its thread could not be reached: ${work.delivery.error}`
  if (view.stage === 'tnega.queued') return 'Starting its thread'
  if (work.latestReport) return work.latestReport.text
  if (work.ended?.reason) return work.ended.reason
  return work.mandate.scope
}

/** `issue/212` → `issue #212`, `pr/214` → `pull request #214`, `check/main` → `checks on main`. */
export function topicLabel(topic: Pick<DeskTopicView, 'externalKey' | 'title'> | undefined): string {
  if (!topic) return 'a conversation'
  const [kind, rest] = splitKey(topic.externalKey)
  if (kind === 'issue' && rest) return `issue #${rest}`
  if (kind === 'pr' && rest) return `pull request #${rest}`
  if (kind === 'check' && rest) return `checks on ${rest}`
  return topic.title ?? topic.externalKey
}

function splitKey(key: string): [string, string | undefined] {
  const at = key.indexOf('/')
  return at < 0 ? [key, undefined] : [key.slice(0, at), key.slice(at + 1)]
}

/** The Topic a Work was asked on, when the view names it. */
export function originTopic(view: DeskWorkView): DeskTopicView | undefined {
  return view.topics?.find(topic => topic.id === view.work.origin.topicId)
}

/** Pull requests the Work opened, newest last. */
export function ownPullRequests(view: DeskWorkView): DeskTopicView[] {
  const own = new Set(view.follows.filter(follow => follow.own).map(follow => follow.topicId))
  return (view.topics ?? []).filter(topic => own.has(topic.id))
}

export function askerName(view: DeskWorkView): string {
  const actor = view.work.mandate.askedBy.actor
  return actor.name ?? actor.id
}

/**
 * Where it came from and why it may run: `alice asked on issue #212`, or for
 * an inferred Work the rules it runs under. `rules` names them by text.
 */
export function whyLine(view: DeskWorkView, rules: DeskPolicy['body']['rules'] = []): string {
  const mandate = view.work.mandate
  const where = topicLabel(originTopic(view))
  if (mandate.strength === 'inferred') {
    const named = mandate.rules.map(id => `“${rules.find(rule => rule.id === id)?.text ?? id}”`)
    const under = named.length === 1 ? `Rule ${named[0]}` : named.length > 1 ? `Rules ${named.join(', ')}` : 'A rule'
    return `${under} · ${askerName(view)} on ${where}`
  }
  if (mandate.grantedBy) return `You took it up · ${askerName(view)} on ${where}`
  return `${askerName(view)} asked on ${where}`
}

/** `now`, `12 min`, `3 h`, `2 d`. */
export function age(at: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h`
  return `${Math.floor(hours / 24)} d`
}

export function greeting(hour: number): string {
  if (hour < 5) return 'Good evening'
  if (hour < 12) return 'Good morning'
  if (hour < 18) return 'Good afternoon'
  return 'Good evening'
}

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten']

function count(n: number, one: string, many: string, lower = false): string {
  const word = n <= 10 ? WORDS[n] ?? String(n) : String(n)
  return `${lower ? word.toLowerCase() : word} ${n === 1 ? one : many}`
}

/** The line under the greeting: what waits for you, what runs, what is ready. */
export function todaySummary(lanes: Readonly<Record<DeskLane, number>>): string {
  const parts: string[] = []
  if (lanes.needs) parts.push(`${count(lanes.needs, 'thing waits', 'things wait')} for you`)
  if (lanes.working) parts.push(`${count(lanes.working, 'piece of work is', 'pieces of work are', parts.length > 0)} running`)
  if (lanes.ready) parts.push(`${count(lanes.ready, 'is', 'are', parts.length > 0)} ready to look at`)
  if (parts.length === 0) return 'Nothing needs you. tnega is listening.'
  const [first, ...rest] = parts
  if (rest.length === 0) return `${first}.`
  return `${first}. ${rest.length === 2 ? `${capital(rest[0] ?? '')}, and ${rest[1]}` : capital(rest[0] ?? '')}.`
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export interface DeskLaneGroup {
  lane: DeskLane
  works: DeskWorkView[]
}

/** Works by lane, newest change first; empty lanes left out, `doneLimit` most recent finished ones kept. */
export function lanes(views: readonly DeskWorkView[], doneLimit = 5): DeskLaneGroup[] {
  const groups: DeskLaneGroup[] = []
  for (const lane of DESK_LANES) {
    const works = views.filter(view => laneOf(view) === lane).sort((a, b) => deskWorkTouched(b) - deskWorkTouched(a))
    const kept = lane === 'done' ? works.slice(0, doneLimit) : works
    if (kept.length) groups.push({ lane, works: kept })
  }
  return groups
}

export function laneCounts(views: readonly DeskWorkView[]): Record<DeskLane, number> {
  const counts: Record<DeskLane, number> = { needs: 0, working: 0, ready: 0, others: 0, done: 0 }
  for (const view of views) counts[laneOf(view)] += 1
  return counts
}

/** Splits a typed list of logins (`alice, bob` or one per line) into a clean list. */
export function loginList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map(entry => entry.trim().replace(/^@/, '')).filter(Boolean))]
}
