/**
 * Snow over the chat (docs/design/app.md, "Snow"): flakes fall over the work surface and settle on
 * the top edges of the filled things in it, the user's bubbles, code blocks, cards and the composer.
 * This file is the simulation alone, with no DOM, so it can be tested; `Snowfall.tsx` measures the
 * page and draws.
 */

export type SnowSetting = 'season' | 'on' | 'off'

/** The snow season: the middle of December to Epiphany, on this device's calendar. */
export function inSnowSeason(date: Date): boolean {
  const month = date.getMonth()
  const day = date.getDate()
  return (month === 11 && day >= 15) || (month === 0 && day <= 6)
}

export function snowFalls(setting: SnowSetting, date: Date, reducedMotion: boolean): boolean {
  if (reducedMotion || setting === 'off') return false
  return setting === 'on' || inSnowSeason(date)
}

export interface Flake {
  x: number
  y: number
  /** Radius in px. */
  r: number
  /** Fall speed, px per second. */
  vy: number
  /** How far it sways, px, and where in its sway it is. */
  sway: number
  phase: number
}

/** A top edge snow can settle on, in the canvas's coordinates. */
export interface Ledge {
  left: number
  top: number
  width: number
  /** The corner radius: snow thins out over a rounded corner. */
  radius: number
}

/** Settled snow is kept in columns this wide. */
export const COLUMN = 3
/** The deepest settled snow gets, in px. */
export const MAX_DEPTH = 7
/** How fast settled snow melts, px per second, so it stays a thin layer. */
const MELT = 0.02

export type Random = () => number

export function makeFlake(width: number, height: number, random: Random, top = false): Flake {
  const r = 1 + random() * 1.8
  return {
    x: random() * width,
    y: top ? -r - random() * 40 : random() * height,
    r,
    // Bigger flakes are nearer, so they fall a little faster.
    vy: 18 + r * 12 + random() * 10,
    sway: 6 + random() * 14,
    phase: random() * Math.PI * 2,
  }
}

/** How many flakes a surface this size gets: light, never a blizzard. */
export function flakeCount(width: number, height: number): number {
  return Math.max(12, Math.min(140, Math.round((width * height) / 11000)))
}

/** The deepest a column may get: thinner towards rounded corners. */
export function columnCap(ledge: Ledge, column: number, columns: number): number {
  const x = (column + 0.5) * COLUMN
  const edge = Math.min(x, ledge.width - x)
  const radius = Math.max(ledge.radius, COLUMN)
  if (edge >= radius) return MAX_DEPTH
  if (edge <= 0 || columns <= 0) return 0
  return MAX_DEPTH * (edge / radius)
}

export function columnsFor(ledge: Ledge): number {
  return Math.max(1, Math.floor(ledge.width / COLUMN))
}

/** Lay a flake of radius `r` down at `x` (measured from the ledge's left) on its columns. */
export function settle(depths: Float32Array, ledge: Ledge, x: number, r: number): void {
  const columns = depths.length
  const center = Math.floor(x / COLUMN)
  const spread = Math.max(2, Math.round(r * 1.5))
  for (let offset = -spread; offset <= spread; offset++) {
    const column = center + offset
    if (column < 0 || column >= columns) continue
    const gain = r * 1.1 * (1 - Math.abs(offset) / (spread + 1))
    depths[column] = Math.min(columnCap(ledge, column, columns), (depths[column] ?? 0) + gain)
  }
  // Snow does not stand in towers: a column far above its neighbours slides onto them.
  for (let column = 1; column < columns - 1; column++) {
    const here = depths[column] ?? 0
    for (const side of [column - 1, column + 1]) {
      const there = depths[side] ?? 0
      if (here - there > 1.6) {
        const move = (here - there) / 3
        depths[column] = here - move
        depths[side] = Math.min(columnCap(ledge, side, columns), there + move)
      }
    }
  }
}

export function melt(depths: Float32Array, seconds: number): void {
  for (let column = 0; column < depths.length; column++) {
    depths[column] = Math.max(0, (depths[column] ?? 0) - MELT * seconds)
  }
}

/** Keep the snow on a ledge whose width changed, stretched to its new columns. */
export function resample(depths: Float32Array, columns: number): Float32Array {
  if (depths.length === columns) return depths
  const next = new Float32Array(columns)
  for (let column = 0; column < columns; column++) {
    next[column] = depths[Math.min(depths.length - 1, Math.floor((column / columns) * depths.length))] ?? 0
  }
  return next
}

export interface SnowWorld {
  width: number
  height: number
  flakes: Flake[]
}

/**
 * Move every flake on by `seconds`. A flake that crosses the top of a ledge settles there
 * (`onLand` adds it to that ledge's snow) and a new one starts above the surface.
 */
export function step(
  world: SnowWorld,
  ledges: readonly Ledge[],
  seconds: number,
  time: number,
  random: Random,
  onLand: (ledge: number, x: number, r: number) => void,
): void {
  const { width, height } = world
  for (let index = 0; index < world.flakes.length; index++) {
    const flake = world.flakes[index]
    if (!flake) continue
    const before = flake.y
    flake.y += flake.vy * seconds
    const x = flakeX(flake, time)
    let landed = false
    for (let at = 0; at < ledges.length; at++) {
      const ledge = ledges[at]
      if (!ledge) continue
      if (before + flake.r <= ledge.top && flake.y + flake.r > ledge.top && x >= ledge.left && x <= ledge.left + ledge.width) {
        onLand(at, x - ledge.left, flake.r)
        landed = true
        break
      }
    }
    if (landed || flake.y - flake.r > height) world.flakes[index] = makeFlake(width, height, random, true)
  }
}

/** Where a flake is drawn now: its fall plus its sway. */
export function flakeX(flake: Flake, time: number): number {
  return flake.x + Math.sin(time * 0.9 + flake.phase) * flake.sway
}
