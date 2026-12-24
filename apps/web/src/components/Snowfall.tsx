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
/** Throttle DOM-mutation / resize re-measurement during active streaming (never on idle frames). */
const MEASURE_INTERVAL_MS = 120

interface CachedLedge {
  element: Element
  /** Position relative to host top at `measuredScrollTop`. */
  left: number
  top: number
  width: number
  radius: number
  inScroller: boolean
}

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
    const radii = new WeakMap<Element, number>()
    let found: Element[] = []
    let cached: CachedLedge[] = []
    let scrollerEl: Element | null = null
    let scrollerBounds: { top: number; bottom: number } | undefined
    let measuredScrollTop = 0
    let observedContent: Element | null = null
    let ledges: Ledge[] = []
    let visible: Element[] = []
    let colours = { snow: 'transparent', flake: 'transparent', shade: 'transparent' }
    let domDirty = true
    let layoutDirty = true
    let colorsDirty = true
    let forceMeasure = true
    let lastMeasure = -Infinity
    let last = performance.now()
    let frame = 0
    let disposed = false

    const readColours = () => {
      colorsDirty = false
      const style = getComputedStyle(element)
      const read = (name: string) => style.getPropertyValue(name).trim() || 'transparent'
      colours = { snow: read('--snow'), flake: read('--snow-flake'), shade: read('--snow-shade') }
    }

    const syncScrollerObserver = () => {
      const nextScroller = host.querySelector('.conv-scroll')
      const nextContent = nextScroller?.firstElementChild ?? null
      if (nextScroller !== scrollerEl) {
        if (scrollerEl) resizeObserver.unobserve(scrollerEl)
        scrollerEl = nextScroller
        if (scrollerEl) resizeObserver.observe(scrollerEl)
      }
      if (nextContent !== observedContent) {
        if (observedContent) resizeObserver.unobserve(observedContent)
        observedContent = nextContent
        if (observedContent) resizeObserver.observe(observedContent)
      }
    }

    const projectLedges = () => {
      const scrollDelta = scrollerEl ? scrollerEl.scrollTop - measuredScrollTop : 0
      const nextLedges: Ledge[] = []
      const nextVisible: Element[] = []
      for (const item of cached) {
        const top = item.inScroller ? item.top - scrollDelta : item.top
        if (item.width < 12 || top < 0 || top > world.height) continue
        if (item.inScroller && scrollerBounds && (top < scrollerBounds.top || top > scrollerBounds.bottom)) continue
        nextVisible.push(item.element)
        nextLedges.push({ left: item.left, top, width: item.width, radius: item.radius })
      }
      visible = nextVisible
      ledges = nextLedges
    }

    const refreshDom = () => {
      domDirty = false
      found = Array.from(host.querySelectorAll(LEDGES))
      for (const each of found) {
        if (!radii.has(each)) {
          radii.set(each, Number.parseFloat(getComputedStyle(each).borderTopLeftRadius) || 0)
        }
      }
      syncScrollerObserver()
    }

    const measureAll = (now: number) => {
      lastMeasure = now
      layoutDirty = false
      forceMeasure = false
      if (world.width === 0 || world.height === 0) {
        cached = []
        visible = []
        ledges = []
        return
      }
      const origin = host.getBoundingClientRect()
      const scrollerRect = scrollerEl?.getBoundingClientRect()
      scrollerBounds = scrollerRect
        ? { top: scrollerRect.top - origin.top, bottom: scrollerRect.bottom - origin.top }
        : undefined
      measuredScrollTop = scrollerEl ? scrollerEl.scrollTop : 0
      const nextCached: CachedLedge[] = []
      for (const each of found) {
        const box = each.getBoundingClientRect()
        if (box.width < 12) continue
        const inScroller = Boolean(scrollerEl && each.closest('.conv-scroll'))
        const radius = radii.get(each) ?? 0
        nextCached.push({
          element: each,
          left: box.left - origin.left,
          top: box.top - origin.top,
          width: box.width,
          radius,
          inScroller,
        })
      }
      cached = nextCached
      projectLedges()
    }

    const canRun = () => !disposed && !document.hidden && world.width > 0 && world.height > 0

    const scheduleFrame = () => {
      if (frame !== 0 || !canRun()) return
      last = performance.now()
      frame = requestAnimationFrame(tick)
    }

    const stopFrame = () => {
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
    }

    const resize = () => {
      const ratio = window.devicePixelRatio || 1
      const width = host.clientWidth
      const height = host.clientHeight
      if (width !== world.width || height !== world.height) {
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
      layoutDirty = true
      forceMeasure = true
      if (canRun()) scheduleFrame()
      else stopFrame()
    }

    const draw = (time: number) => {
      context.clearRect(0, 0, world.width, world.height)
      // Settled snow: one soft drift along the top of each ledge, with a crisp 1px ridge stroke.
      if (colours.snow !== 'transparent') {
        const hasShade = colours.shade !== 'transparent'
        context.fillStyle = colours.snow
        if (hasShade) {
          context.strokeStyle = colours.shade
          context.lineWidth = 1
        }
        for (let index = 0; index < ledges.length; index++) {
          const ledge = ledges[index]
          const target = visible[index]
          const depths = target ? snow.get(target) : undefined
          if (!ledge || !depths) continue
          let visibleSnow = false
          for (let column = 0; column < depths.length; column++) {
            if ((depths[column] ?? 0) > 0.2) {
              visibleSnow = true
              break
            }
          }
          if (!visibleSnow) continue
          context.beginPath()
          context.moveTo(ledge.left, ledge.top)
          for (let column = 0; column < depths.length; column++) {
            context.lineTo(ledge.left + (column + 0.5) * COLUMN, ledge.top - (depths[column] ?? 0))
          }
          context.lineTo(ledge.left + ledge.width, ledge.top)
          context.closePath()
          context.fill()
          if (hasShade) {
            context.beginPath()
            context.moveTo(ledge.left, ledge.top)
            for (let column = 0; column < depths.length; column++) {
              context.lineTo(ledge.left + (column + 0.5) * COLUMN, ledge.top - (depths[column] ?? 0))
            }
            context.lineTo(ledge.left + ledge.width, ledge.top)
            context.stroke()
          }
        }
      }
      if (colours.flake !== 'transparent') {
        context.fillStyle = colours.flake
        for (const flake of world.flakes) {
          context.beginPath()
          context.arc(flakeX(flake, time), flake.y, flake.r, 0, Math.PI * 2)
          context.fill()
        }
      }
    }

    const tick = (now: number) => {
      frame = 0
      if (!canRun()) return
      frame = requestAnimationFrame(tick)
      if (colorsDirty) readColours()
      const seconds = Math.min(0.05, (now - last) / 1000)
      last = now
      if ((domDirty || layoutDirty) && (forceMeasure || now - lastMeasure >= MEASURE_INTERVAL_MS)) {
        if (domDirty) refreshDom()
        measureAll(now)
      }
      for (let index = 0; index < ledges.length; index++) {
        const target = visible[index]
        const ledge = ledges[index]
        if (!target || !ledge) continue
        const columns = columnsFor(ledge)
        const depths = snow.get(target)
        const next = depths ? resample(depths, columns) : new Float32Array(columns)
        melt(next, seconds)
        if (next !== depths) snow.set(target, next)
      }
      step(world, ledges, seconds, now / 1000, random, (index, x, r) => {
        const target = visible[index]
        const ledge = ledges[index]
        const depths = target ? snow.get(target) : undefined
        if (depths && ledge) settle(depths, ledge, x, r)
      })
      draw(now / 1000)
    }

    const resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === host) {
          resize()
          return
        }
      }
      layoutDirty = true
    })
    resizeObserver.observe(host)

    const themeObserver = new MutationObserver(() => {
      colorsDirty = true
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-palette'],
    })

    const domObserver = new MutationObserver(() => {
      domDirty = true
      layoutDirty = true
    })
    domObserver.observe(host, { childList: true, subtree: true })

    const onScroll = (event: Event) => {
      if (scrollerEl && event.target === scrollerEl && !layoutDirty) projectLedges()
    }
    host.addEventListener('scroll', onScroll, { capture: true, passive: true })

    const colorScheme = window.matchMedia('(prefers-color-scheme: dark)')
    const onColorScheme = () => { colorsDirty = true }
    colorScheme.addEventListener('change', onColorScheme)

    const onVisibility = () => {
      if (document.hidden) {
        stopFrame()
        return
      }
      colorsDirty = true
      domDirty = true
      layoutDirty = true
      forceMeasure = true
      scheduleFrame()
    }
    document.addEventListener('visibilitychange', onVisibility)

    resize()
    return () => {
      disposed = true
      stopFrame()
      resizeObserver.disconnect()
      themeObserver.disconnect()
      domObserver.disconnect()
      host.removeEventListener('scroll', onScroll, { capture: true })
      colorScheme.removeEventListener('change', onColorScheme)
      document.removeEventListener('visibilitychange', onVisibility)
      context.clearRect(0, 0, element.width, element.height)
    }
  }, [snowing])

  if (!snowing) return null
  return <canvas ref={canvas} className="snowfall" aria-hidden />
}
