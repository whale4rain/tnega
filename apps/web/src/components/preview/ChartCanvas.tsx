import type { ChartConfiguration } from 'chart.js'
import { useEffect, useRef } from 'react'
import type { ChartView } from '../../lib/ooxml-chart'

const SERIES_TOKENS = [
  '--syntax-function',
  '--syntax-number',
  '--syntax-property',
  '--syntax-string',
  '--syntax-keyword',
  '--syntax-type',
  '--syntax-comment',
  '--border-strong',
] as const

interface ChartTheme {
  palette: string[]
  surface: string
  text: string
  grid: string
}

function readChartTheme(): ChartTheme {
  if (typeof document === 'undefined') {
    return { palette: [], surface: '', text: '', grid: '' }
  }
  const style = getComputedStyle(document.documentElement)
  const token = (name: string) => style.getPropertyValue(name).trim()
  return {
    palette: SERIES_TOKENS.map(token).filter(Boolean),
    surface: token('--surface') || token('--bg'),
    text: token('--text-2') || token('--text'),
    grid: token('--border'),
  }
}

function withAlpha(color: string, alpha: number): string {
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const raw = hex[1]!.length === 3 ? hex[1]!.split('').map(ch => ch + ch).join('') : hex[1]!
    const n = parseInt(raw, 16)
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
  }
  const rgb = color.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i)
  if (rgb) return `rgba(${rgb[1]}, ${rgb[2]}, ${rgb[3]}, ${alpha})`
  return color
}

export function chartConfig(chart: ChartView, theme: ChartTheme = readChartTheme()): ChartConfiguration {
  const round = chart.kind === 'pie' || chart.kind === 'doughnut'
  const fallback = theme.palette[0] ?? theme.text
  const pick = (index: number) => theme.palette[index % theme.palette.length] ?? fallback
  const datasets = chart.series.map((series, index) => {
    const color = series.color ?? pick(index)
    return {
      label: series.name,
      data: series.values,
      backgroundColor: round ? chart.categories.map((_, point) => pick(point)) : color,
      borderColor: round ? (theme.surface || color) : color,
      ...(chart.kind === 'area' ? { fill: true, backgroundColor: withAlpha(color, 0.4) } : {}),
    }
  })
  const type: 'bar' | 'line' | 'pie' | 'doughnut' = chart.kind === 'column' || chart.kind === 'bar'
    ? 'bar'
    : chart.kind === 'pie' || chart.kind === 'doughnut' ? chart.kind : 'line'
  const tickColor = theme.text || undefined
  const gridColor = theme.grid || undefined
  return {
    type,
    data: { labels: chart.categories, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      ...(chart.kind === 'bar' ? { indexAxis: 'y' as const } : {}),
      plugins: {
        legend: { position: 'bottom' as const, ...(tickColor ? { labels: { color: tickColor } } : {}) },
        ...(chart.title ? { title: { display: true, text: chart.title, ...(tickColor ? { color: tickColor } : {}) } } : {}),
      },
      ...(!round ? {
        scales: {
          x: {
            stacked: chart.stacked,
            ...(tickColor ? { ticks: { color: tickColor } } : {}),
            ...(gridColor ? { grid: { color: gridColor } } : {}),
          },
          y: {
            stacked: chart.stacked,
            beginAtZero: true,
            ...(tickColor ? { ticks: { color: tickColor } } : {}),
            ...(gridColor ? { grid: { color: gridColor } } : {}),
          },
        },
      } : {}),
    },
  }
}

/** Draws a chart read out of an Office file; only the needed chart.js parts load on first chart. */
export function ChartCanvas({ chart, fill = false }: { chart: ChartView; fill?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let cancelled = false
    let instance: { destroy(): void } | undefined
    void import('./chart-runtime').then(({ Chart }) => {
      if (cancelled || !canvas.current) return
      instance = new Chart(canvas.current, chartConfig(chart))
    })
    return () => {
      cancelled = true
      instance?.destroy()
    }
  }, [chart])
  if (fill) {
    // Fills a box the document already sized for the chart.
    return <div className="chart-fill"><canvas ref={canvas} role="img" aria-label={chart.title ?? 'Chart'} /></div>
  }
  return (
    <figure className="chart-figure">
      {chart.kind === 'other'
        ? <div className="file-preview-status">This chart type can't be previewed. Download the file to see it.</div>
        : <div className="chart-canvas"><canvas ref={canvas} role="img" aria-label={chart.title ?? 'Chart'} /></div>}
      {chart.anchor && <figcaption className="muted small">Placed at {chart.anchor}</figcaption>}
    </figure>
  )
}
