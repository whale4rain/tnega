import { describe, expect, it } from 'vitest'
import { COLUMN, MAX_DEPTH, columnCap, columnsFor, flakeCount, inSnowSeason, melt, resample, settle, snowFalls, step, type Ledge, type SnowWorld } from './snow'

const fixed = () => 0.5

describe('snow season and setting', () => {
  it('falls from mid-December to Epiphany when set to the season', () => {
    expect(inSnowSeason(new Date(2026, 11, 24))).toBe(true)
    expect(inSnowSeason(new Date(2027, 0, 6))).toBe(true)
    expect(inSnowSeason(new Date(2027, 0, 7))).toBe(false)
    expect(inSnowSeason(new Date(2026, 11, 14))).toBe(false)
    expect(inSnowSeason(new Date(2026, 6, 1))).toBe(false)
  })

  it('follows the setting, and never falls under reduced motion', () => {
    const summer = new Date(2026, 6, 1)
    const christmas = new Date(2026, 11, 25)
    expect(snowFalls('season', christmas, false)).toBe(true)
    expect(snowFalls('season', summer, false)).toBe(false)
    expect(snowFalls('on', summer, false)).toBe(true)
    expect(snowFalls('off', christmas, false)).toBe(false)
    expect(snowFalls('on', christmas, true)).toBe(false)
  })

  it('keeps the flake count light on any surface', () => {
    expect(flakeCount(200, 200)).toBe(12)
    expect(flakeCount(4000, 3000)).toBe(140)
  })
})

describe('settling', () => {
  const ledge: Ledge = { left: 100, top: 300, width: 300, radius: 16 }

  it('lands a flake that crosses the top of a ledge and starts a new one above', () => {
    const world: SnowWorld = { width: 600, height: 800, flakes: [{ x: 200, y: 290, r: 2, vy: 400, sway: 0, phase: 0 }] }
    const landed: Array<[number, number]> = []
    step(world, [ledge], 0.05, 0, fixed, (index, x) => landed.push([index, x]))
    expect(landed).toEqual([[0, 100]])
    expect(world.flakes[0]?.y).toBeLessThan(0)
  })

  it('lets a flake beside the ledge fall past it', () => {
    const world: SnowWorld = { width: 600, height: 800, flakes: [{ x: 50, y: 290, r: 2, vy: 400, sway: 0, phase: 0 }] }
    const landed: number[] = []
    step(world, [ledge], 0.05, 0, fixed, index => landed.push(index))
    expect(landed).toEqual([])
    expect(world.flakes[0]?.y).toBeCloseTo(310)
  })

  it('builds a thin drift that never passes the cap and thins over rounded corners', () => {
    const depths = new Float32Array(columnsFor(ledge))
    for (let i = 0; i < 400; i++) settle(depths, ledge, 150, 2.5)
    expect(Math.max(...depths)).toBeLessThanOrEqual(MAX_DEPTH)
    expect(Math.max(...depths)).toBeGreaterThan(MAX_DEPTH - 1)
    expect(columnCap(ledge, 0, depths.length)).toBeLessThan(MAX_DEPTH / 3)
    for (let i = 0; i < 200; i++) settle(depths, ledge, 1, 2.5)
    expect(depths[0]).toBeLessThanOrEqual(columnCap(ledge, 0, depths.length))
  })

  it('melts away and keeps its snow when the ledge changes width', () => {
    const depths = new Float32Array(10).fill(3)
    const wider = resample(depths, 20)
    expect(wider.length).toBe(20)
    expect(wider[19]).toBe(3)
    melt(wider, 1000)
    expect(Math.max(...wider)).toBe(0)
    expect(COLUMN).toBeGreaterThan(0)
  })
})
