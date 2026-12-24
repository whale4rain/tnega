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
}

export const PANEL_SHORTCUTS: Record<PanelShortcutTarget, PanelShortcut> = {
  changes: { key: 'd', shift: true, label: 'D' },
  files: { key: 'f', shift: true, label: 'F' },
  terminal: { key: '`', shift: false, label: '`' },
  sidechat: { key: ';', shift: false, label: ';' },
}

/** The panel tab a key press opens, if any: Ctrl (⌘ on a Mac), Shift where the shortcut has it, never Alt. */
export function panelShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>): PanelShortcutTarget | undefined {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return undefined
  const key = event.key.toLowerCase()
  for (const [target, shortcut] of Object.entries(PANEL_SHORTCUTS)) {
    if (shortcut.key === key && shortcut.shift === event.shiftKey && isTarget(target)) return target
  }
  return undefined
}

function isTarget(value: string): value is PanelShortcutTarget {
  return value in PANEL_SHORTCUTS
}

/** "Ctrl+Shift+D", or "⌘⇧D" on a Mac. */
export function shortcutLabel(shortcut: PanelShortcut, mac = isMac()): string {
  return mac ? `⌘${shortcut.shift ? '⇧' : ''}${shortcut.label}` : `Ctrl+${shortcut.shift ? 'Shift+' : ''}${shortcut.label}`
}

function isMac(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
}
