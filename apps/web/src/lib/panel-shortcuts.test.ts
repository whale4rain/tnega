import { expect, it } from 'vitest'
import { PANEL_SHORTCUTS, panelShortcut, shortcutLabel } from './panel-shortcuts'

const press = (key: string, more: { shiftKey?: boolean; metaKey?: boolean; altKey?: boolean; ctrlKey?: boolean } = {}) =>
  ({ key, ctrlKey: more.ctrlKey ?? !more.metaKey, metaKey: more.metaKey ?? false, shiftKey: more.shiftKey ?? false, altKey: more.altKey ?? false })

it('maps the side-panel shortcuts to their tabs, with Ctrl or ⌘', () => {
  expect(panelShortcut(press('D', { shiftKey: true }))).toBe('changes')
  expect(panelShortcut(press('F', { shiftKey: true, metaKey: true }))).toBe('files')
  expect(panelShortcut(press('`'))).toBe('terminal')
  expect(panelShortcut(press(';'))).toBe('sidechat')
  // Without Shift, with Alt or with no modifier these are other keys.
  expect(panelShortcut(press('d'))).toBeUndefined()
  expect(panelShortcut(press('D', { shiftKey: true, altKey: true }))).toBeUndefined()
  expect(panelShortcut({ ...press(';'), ctrlKey: false })).toBeUndefined()
})

it('writes shortcuts the way each platform does', () => {
  expect(shortcutLabel(PANEL_SHORTCUTS.changes, false)).toBe('Ctrl+Shift+D')
  expect(shortcutLabel(PANEL_SHORTCUTS.changes, true)).toBe('⌘⇧D')
  expect(shortcutLabel(PANEL_SHORTCUTS.sidechat, false)).toBe('Ctrl+;')
})
