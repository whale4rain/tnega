import { useEffect } from 'react'
import { useStoredState } from './hooks'
import type { SnowSetting } from './snow'

/**
 * How information is displayed on this device: the colour palette (inside the
 * light/dark mode from `useTheme`), density, text size and reading width.
 * Each choice is a `data-*` attribute on the root element; tokens.css maps it
 * to tokens, so components need no changes. index.html applies the same
 * stored values before first paint.
 */
export const PALETTES = [
  { id: 'paper', label: 'Paper', description: 'Warm frame, white pages, ink; rust only when something needs you' },
  { id: 'umbrella', label: 'Umbrella', description: 'Flat greys and one ink; the hand marks what matters' },
  { id: 'carbon', label: 'Carbon', description: 'Calm neutral greys with an ink accent, no tint' },
  { id: 'sky', label: 'Sky', description: 'Cool blue-grey with a clear-sky accent' },
  { id: 'sand', label: 'Sand', description: 'Warm paper and ink, terracotta accent' },
  { id: 'forest', label: 'Forest', description: 'Green-grey neutrals, deep teal accent' },
  { id: 'graphite', label: 'Graphite', description: 'Neutral greys with the strongest contrast' },
] as const

export type Palette = typeof PALETTES[number]['id']
export type Density = 'compact' | 'comfortable'
export type TextSize = 'small' | 'default' | 'large'
export type ReadingWidth = 'narrow' | 'standard' | 'wide' | 'full'
/**
 * How much of the material is glass: the shells that float over the app, the
 * app's own chrome as well, or none of it (a solid app).
 */
export type Glass = 'floating' | 'full' | 'off'

export interface DisplayPreferences {
  palette: Palette
  density: Density
  textSize: TextSize
  readingWidth: ReadingWidth
  glass: Glass
  /** Snow over the chat: in the season only, always, or never (components/Snowfall.tsx). */
  snow: SnowSetting
}

export const DISPLAY_OPTIONS = {
  palette: PALETTES.map(palette => palette.id),
  density: ['compact', 'comfortable'],
  textSize: ['small', 'default', 'large'],
  readingWidth: ['narrow', 'standard', 'wide', 'full'],
  glass: ['floating', 'full', 'off'],
  snow: ['season', 'on', 'off'],
} as const satisfies { [K in keyof DisplayPreferences]: readonly DisplayPreferences[K][] }

export const DISPLAY_DEFAULTS: DisplayPreferences = { palette: 'paper', density: 'compact', textSize: 'default', readingWidth: 'standard', glass: 'off', snow: 'season' }

/** Storage key and root attribute of each preference; index.html mirrors these. */
export const DISPLAY_KEYS = {
  palette: { storage: 'tnega.palette', attribute: 'palette' },
  density: { storage: 'tnega.density', attribute: 'density' },
  textSize: { storage: 'tnega.textSize', attribute: 'textSize' },
  readingWidth: { storage: 'tnega.readingWidth', attribute: 'reading' },
  glass: { storage: 'tnega.glass', attribute: 'glass' },
  snow: { storage: 'tnega.snow', attribute: 'snow' },
} as const satisfies { [K in keyof DisplayPreferences]: { storage: string; attribute: string } }

export function applyDisplay(root: HTMLElement, preferences: DisplayPreferences): void {
  for (const key of Object.keys(DISPLAY_KEYS) as Array<keyof DisplayPreferences>) {
    root.dataset[DISPLAY_KEYS[key].attribute] = preferences[key]
  }
}

export type DisplayChange = <K extends keyof DisplayPreferences>(key: K, value: DisplayPreferences[K]) => void

export function useDisplay(): [DisplayPreferences, DisplayChange] {
  const [palette, setPalette] = useStoredState<Palette>(DISPLAY_KEYS.palette.storage, DISPLAY_DEFAULTS.palette, DISPLAY_OPTIONS.palette)
  const [density, setDensity] = useStoredState<Density>(DISPLAY_KEYS.density.storage, DISPLAY_DEFAULTS.density, DISPLAY_OPTIONS.density)
  const [textSize, setTextSize] = useStoredState<TextSize>(DISPLAY_KEYS.textSize.storage, DISPLAY_DEFAULTS.textSize, DISPLAY_OPTIONS.textSize)
  const [readingWidth, setReadingWidth] = useStoredState<ReadingWidth>(DISPLAY_KEYS.readingWidth.storage, DISPLAY_DEFAULTS.readingWidth, DISPLAY_OPTIONS.readingWidth)
  const [glass, setGlass] = useStoredState<Glass>(DISPLAY_KEYS.glass.storage, DISPLAY_DEFAULTS.glass, DISPLAY_OPTIONS.glass)
  const [snow, setSnow] = useStoredState<SnowSetting>(DISPLAY_KEYS.snow.storage, DISPLAY_DEFAULTS.snow, DISPLAY_OPTIONS.snow)
  useEffect(() => {
    applyDisplay(document.documentElement, { palette, density, textSize, readingWidth, glass, snow })
  }, [palette, density, textSize, readingWidth, glass, snow])
  const change: DisplayChange = (key, value) => {
    const setters: { [K in keyof DisplayPreferences]: (value: DisplayPreferences[K]) => void } = {
      palette: setPalette, density: setDensity, textSize: setTextSize, readingWidth: setReadingWidth,
      glass: setGlass, snow: setSnow,
    }
    setters[key](value)
  }
  return [{ palette, density, textSize, readingWidth, glass, snow }, change]
}
