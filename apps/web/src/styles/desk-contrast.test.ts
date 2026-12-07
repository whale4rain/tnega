import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * The Desk keeps its own tokens (desk.css, the super-agent designs' look), so
 * it holds the same floor as the app's palettes: body text 7:1, every text
 * colour and status colour 4.5:1, on every surface, light and dark.
 */
const css = readFileSync(new URL('./desk.css', import.meta.url), 'utf8')

function tokens(selector: RegExp): Record<string, string> {
  const block = css.match(selector)?.[1] ?? ''
  return Object.fromEntries([...block.matchAll(/--d-([\w-]+):\s*(#[0-9a-f]{6})\s*;/giu)].map(match => [match[1] ?? '', (match[2] ?? '').toLowerCase()]))
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map(index => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0)
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05)
}

const THEMES: Array<[string, Record<string, string>]> = [
  ['light', tokens(/^\.desk \{([\s\S]*?)\n\}/mu)],
  ['dark', tokens(/^:root\[data-theme="dark"\] \.desk \{([\s\S]*?)\n\}/mu)],
]

describe.each(THEMES)('the Desk, %s', (_name, t) => {
  it('defines its surfaces and text', () => {
    for (const token of ['bg', 'side', 'surface', 'sunken', 'text', 'text-2', 'text-3', 'accent', 'inverse', 'success', 'warn', 'danger']) expect(t[token], token).toMatch(/^#/)
  })

  it('keeps body text at 7:1 and every text and status colour at 4.5:1 on every surface', () => {
    for (const surface of ['bg', 'side', 'surface', 'sunken']) {
      const on = t[surface] ?? ''
      expect(contrast(t.text ?? '', on), `text on ${surface}`).toBeGreaterThanOrEqual(7)
      for (const role of ['text-2', 'text-3', 'success', 'warn', 'danger']) {
        expect(contrast(t[role] ?? '', on), `${role} on ${surface}`).toBeGreaterThanOrEqual(4.5)
      }
    }
    expect(contrast(t.inverse ?? '', t.accent ?? ''), 'primary button text').toBeGreaterThanOrEqual(7)
  })
})
