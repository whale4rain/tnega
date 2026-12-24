/**
 * Keyboard shortcuts that open a side-panel tab (docs/design/app.md, "Side panel"). The App listens for
 * them and the panel's launcher and `+` menu show them, so both read the same table.
 */

export type PanelShortcutTarget = 'changes' | 'files' | 'terminal' | 'sidechat'

export interface PanelShortcut {
  /** `KeyboardEvent.key`, lower case. */
  key: string
  shift: boolean
  /** The key as shown after the modifiers. */
  label: string
  /** Always require Ctrl (never ⌘ on macOS), e.g. to avoid OS shortcuts like ⌘`. */
  ctrlOnly?: boolean
}

export const PANEL_SHORTCUTS: Record<PanelShortcutTarget, PanelShortcut> = {
  changes: { key: 'd', shift: true, label: 'D' },
  files: { key: 'f', shift: true, label: 'F' },
  terminal: { key: '`', shift: false, label: '`', ctrlOnly: true },
  sidechat: { key: ';', shift: false, label: ';' },
}

/** The panel tab a key press opens, if any: Ctrl (or ⌘ on a Mac unless ctrlOnly), Shift where the shortcut has it, never Alt. */
export function panelShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>): PanelShortcutTarget | undefined {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return undefined
  const key = event.key.toLowerCase()
  for (const [target, shortcut] of Object.entries(PANEL_SHORTCUTS)) {
    if (shortcut.key !== key || shortcut.shift !== event.shiftKey || !isTarget(target)) continue
    if (shortcut.ctrlOnly && (!event.ctrlKey || event.metaKey)) continue
    return target
  }
  return undefined
}

function isTarget(value: string): value is PanelShortcutTarget {
  return value in PANEL_SHORTCUTS
}

/** "Ctrl+Shift+D", or "⌘⇧D" on a Mac (except ctrlOnly shortcuts, which always show Ctrl+). */
export function shortcutLabel(shortcut: PanelShortcut, mac = isMac()): string {
  if (mac && !shortcut.ctrlOnly) return `⌘${shortcut.shift ? '⇧' : ''}${shortcut.label}`
  return `Ctrl+${shortcut.shift ? 'Shift+' : ''}${shortcut.label}`
}

/** Unified platform detection preferring modern userAgentData over bare navigator.platform. */
export function isMac(): boolean {
  if (typeof navigator === 'undefined') return false
  const uaData: unknown = 'userAgentData' in navigator ? navigator.userAgentData : undefined
  const hinted = uaData && typeof uaData === 'object' && 'platform' in uaData && typeof uaData.platform === 'string' ? uaData.platform : ''
  const platform = hinted || navigator.userAgent || navigator.platform
  return /Mac|iPhone|iPad/i.test(platform)
}
