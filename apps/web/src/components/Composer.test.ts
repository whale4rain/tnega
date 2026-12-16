// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer, accessOf, accessPatch, type RunSettings } from './Composer'

afterEach(cleanup)

const settings: RunSettings = { agentType: 'work', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' }
const models = [{ id: 'm1', name: 'Model One', protocol: 'openai' as const, reasoningEfforts: ['low' as const, 'high' as const], apiKeySet: true }]

it('puts the model with Thinking inside on the left, and no Mode', () => {
  const onSettingsChange = vi.fn()
  const view = render(createElement(Composer, {
    settings, onSettingsChange, models, defaultModelId: 'm1', commands: [], running: false, locked: false,
    onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  expect(view.queryByRole('button', { name: /^Mode:/ })).toBeNull()
  expect(view.queryByRole('button', { name: /^Reasoning effort:/ })).toBeNull()

  // The trigger names the model the session runs on; at Auto it says nothing more.
  fireEvent.click(view.getByRole('button', { name: 'Model: Model One' }))
  expect(view.getByRole('button', { name: 'Manage models…' })).toBeTruthy()
  fireEvent.click(view.getByRole('option', { name: /^Model One/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ model: 'm1' })

  fireEvent.click(view.getByRole('button', { name: 'Model: Model One' }))
  const thinking = view.getByRole('group', { name: 'Thinking' })
  expect([...thinking.querySelectorAll('[role="option"]')].map(option => option.textContent)).toEqual(['Auto', 'Low', 'High'])
  fireEvent.click(view.getByRole('option', { name: 'High' }))
  expect(onSettingsChange).toHaveBeenCalledWith({ reasoningEffort: 'high' })
})

it('names the chosen thinking level beside the model, and keeps it changeable mid-run', () => {
  const view = render(createElement(Composer, {
    settings: { ...settings, reasoningEffort: 'high' }, onSettingsChange: vi.fn(), models, defaultModelId: 'm1', commands: [],
    running: true, locked: true, modelLocked: false, onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  const model = view.getByRole('button', { name: 'Model: Model One · High' })
  expect(model.hasAttribute('disabled')).toBe(false)
  expect(view.getByRole('button', { name: 'Permissions: Ask first' }).hasAttribute('disabled')).toBe(false)
})

it('has no Thinking for a model without levels', () => {
  const view = render(createElement(Composer, {
    settings, onSettingsChange: vi.fn(), models: [{ ...models[0]!, reasoningEfforts: [] }], defaultModelId: 'm1', commands: [],
    running: false, locked: false, onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  fireEvent.click(view.getByRole('button', { name: 'Model: Model One' }))
  expect(view.queryByRole('group', { name: 'Thinking' })).toBeNull()
})

it('offers permissions as four bare words, then hosts and secrets', () => {
  const onSettingsChange = vi.fn()
  const onOpenSettings = vi.fn()
  const view = render(createElement(Composer, {
    settings, onSettingsChange, models, defaultModelId: 'm1', commands: [], running: false, locked: false, onOpenSettings,
    onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  fireEvent.click(view.getByRole('button', { name: 'Permissions: Ask first' }))
  const options = view.getAllByRole('option')
  expect(options.map(option => option.textContent)).toEqual(['Ask first', 'Edit in folder', 'Auto review', 'Full access'])
  fireEvent.click(view.getByRole('option', { name: 'Auto review' }))
  expect(onSettingsChange).toHaveBeenCalledWith({ permission: 'workspace-write', approvalMode: 'auto' })
  fireEvent.click(view.getByRole('button', { name: 'Permissions: Ask first' }))
  fireEvent.click(view.getByRole('button', { name: 'Hosts and secrets…' }))
  expect(onOpenSettings).toHaveBeenCalledOnce()
})

it('maps each permission word to a sandbox permission and an approver, and back', () => {
  for (const access of ['ask', 'folder', 'review', 'full'] as const) expect(accessOf(accessPatch(access))).toBe(access)
  expect(accessOf({ permission: 'workspace-write' })).toBe('folder')
  expect(accessOf({ permission: 'bypass', approvalMode: 'auto' })).toBe('full')
})

it('puts the text on its own row above one bar: + and the model left, permissions and Send right', () => {
  const view = render(createElement(Composer, {
    settings, onSettingsChange: vi.fn(), models, defaultModelId: 'm1', commands: [], running: false, locked: false,
    onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…', attachFile: async () => 'a.md',
  }))
  const bar = view.container.querySelector('.composer-bar')
  if (!bar) throw new Error('no composer bar')
  expect(bar.querySelector('textarea')).toBeNull()
  const names = [...bar.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
  expect(names).toEqual(['Attach files', 'Model: Model One', 'Permissions: Ask first', 'Send'])
})
