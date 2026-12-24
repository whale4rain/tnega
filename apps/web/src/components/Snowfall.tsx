import { useEffect, useRef, useState } from 'react'
import {
  COLUMN,
  columnsFor,
  flakeCount,
  flakeX,
  makeFlake,
  melt,
  resample,
  settle,
  snowFalls,
  step,
  type Ledge,
  type SnowSetting,
  type SnowWorld,
} from '../lib/snow'

/** The filled things in the chat that snow settles on. */
const LEDGES = '.user-bubble, .composer-box, .composer-stack.has-approval, .agent-body pre, .office-files, .art-card'
/** Find them again this often; their positions are read every frame. */
const REFRESH_MS = 600

function readSetting(): SnowSetting {
  const value = document.documentElement.dataset.snow
  return value === 'on' || value === 'off' ? value : 'season'
}

/** Whether snow should fall now: the Snow setting, the season and reduced motion. */
export function useSnowing(): boolean {
  const [setting, setSetting] = useState<SnowSetting>(readSetting)
  const [reduced, setReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    const observer = new MutationObserver(() => setSetting(readSetting()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-snow'] })
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onMotion = () => setReduced(media.matches)
    media.addEventListener('change', onMotion)
    return () => {
      observer.disconnect()
      media.removeEventListener('change', onMotion)
    }
  }, [])
  return snowFalls(setting, new Date(), reduced)
}

/**
 * Light snow over the work surface that lands on the chat (docs/design/app.md, "Snow"). A canvas
 * that never takes a click; it stops while the window is hidden and under reduced motion.
 */
export function Snowfall() {
  const snowing = useSnowing()
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const element = canvas.current
    const host = element?.parentElement
    const context = element?.getContext('2d')
    if (!snowing || !element || !host || !context) return

    const random = Math.random
    const world: SnowWorld = { width: 0, height: 0, flakes: [] }
    const snow = new WeakMap<Element, Float32Array>()
    let found: Element[] = []
    let ledges: Ledge[] = []
    let visible: Element[] = []
    let colours = { snow: '#fff', flake: '#fff', shade: 'transparent' }
    let lastRefresh = -Infinity
    let last = performance.now()
    let frame = 0

    const resize = () => {
      const ratio = window.devicePixelRatio || 1
      const width = host.clientWidth
      const height = host.clientHeight
      element.width = Math.round(width * ratio)
      element.height = Math.round(height * ratio)
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      const wanted = flakeCount(width, height)
      if (world.flakes.length === 0) world.flakes = Array.from({ length: wanted }, () => makeFlake(width, height, random))
      else if (world.flakes.length < wanted) world.flakes.push(...Array.from({ length: wanted - world.flakes.length }, () => makeFlake(width, height, random, true)))
      else world.flakes.length = wanted
      world.width = width
      world.height = height
    }

    const refresh = (now: number) => {
      lastRefresh = now
      found = Array.from(host.querySelectorAll(LEDGES))
      const style = getComputedStyle(element)
      const read = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback
      colours = { snow: read('--snow', '#fff'), flake: read('--snow-flake', '#fff'), shade: read('--snow-shade', 'transparent') }
    }

    /** The ledges on screen now, each with the element whose snow it carries. */
    const measure = (): Array<{ element: Element; ledge: Ledge }> => {
      const origin = host.getBoundingClientRect()
      const scroller = host.querySelector('.conv-scroll')?.getBoundingClientRect()
      const next: Array<{ element: Element; ledge: Ledge }> = []
      for (const each of found) {
        const box = each.getBoundingClientRect()
        const top = box.top - origin.top
        if (box.width < 12 || top < 0 || top > world.height) continue
        // Inside the scroller, a ledge scrolled under its edge is hidden: nothing lands there.
        if (scroller && each.closest('.conv-scroll') && (box.top < scroller.top || box.top > scroller.bottom)) continue
        const radius = Number.parseFloat(getComputedStyle(each).borderTopLeftRadius) || 0
        next.push({ element: each, ledge: { left: box.left - origin.left, top, width: box.width, radius } })
      }
      return next
    }

    const draw = (time: number) => {
      context.clearRect(0, 0, world.width, world.height)
      // Settled snow: one soft drift along the top of each ledge.
      ledges.forEach((ledge, index) => {
        const target = visible[index]
        const depths = target ? snow.get(target) : undefined
        if (!depths || !depths.some(depth => depth > 0.2)) return
        context.beginPath()
        context.moveTo(ledge.left, ledge.top)
        for (let column = 0; column < depths.length; column++) {
          context.lineTo(ledge.left + (column + 0.5) * COLUMN, ledge.top - (depths[column] ?? 0))
        }
        context.lineTo(ledge.left + ledge.width, ledge.top)
        context.closePath()
        context.shadowColor = colours.shade
        context.shadowBlur = 3
        context.shadowOffsetY = -0.5
        context.fillStyle = colours.snow
        context.fill()
      })
      context.shadowBlur = 0
      context.shadowOffsetY = 0
      context.fillStyle = colours.flake
      for (const flake of world.flakes) {
        context.beginPath()
        context.arc(flakeX(flake, time), flake.y, flake.r, 0, Math.PI * 2)
        context.fill()
      }
    }

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      const seconds = Math.min(0.05, (now - last) / 1000)
      last = now
      if (now - lastRefresh > REFRESH_MS) refresh(now)
      const measured = measure()
      visible = measured.map(each => each.element)
      ledges = measured.map(each => each.ledge)
      measured.forEach(({ element: target, ledge }) => {
        const columns = columnsFor(ledge)
        const depths = snow.get(target)
        const next = depths ? resample(depths, columns) : new Float32Array(columns)
        melt(next, seconds)
        snow.set(target, next)
      })
      step(world, ledges, seconds, now / 1000, random, (index, x, r) => {
        const target = visible[index]
        const ledge = ledges[index]
        const depths = target ? snow.get(target) : undefined
        if (depths && ledge) settle(depths, ledge, x, r)
      })
      draw(now / 1000)
    }

    const observer = new ResizeObserver(resize)
    observer.observe(host)
    resize()
    const onVisibility = () => {
      cancelAnimationFrame(frame)
      if (!document.hidden) {
        last = performance.now()
        frame = requestAnimationFrame(tick)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
      context.clearRect(0, 0, element.width, element.height)
    }
  }, [snowing])

  if (!snowing) return null
  return <canvas ref={canvas} className="snowfall" aria-hidden />
}
