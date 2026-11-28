// @vitest-environment jsdom
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer, SessionControls, type RunSettings } from './Composer'

afterEach(cleanup)

const settings: RunSettings = { agentType: 'work', mode: 'auto', permission: 'read-only', approvalMode: 'manual', reasoningEffort: 'default' }
const models = [{ id: 'm1', name: 'Model One', protocol: 'openai' as const, reasoningEfforts: ['low' as const, 'high' as const], apiKeySet: true }]

it('gives the mode, the model and its effort one word each, each with one job', () => {
  const onSettingsChange = vi.fn()
  const view = render(createElement(Composer, {
    settings, onSettingsChange, models, defaultModelId: 'm1', commands: [], running: false, locked: false,
    onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  // Run settings for the whole session stay in the header.
  expect(view.queryByRole('button', { name: /^Agent:/ })).toBeNull()
  expect(view.queryByRole('button', { name: /^Access:/ })).toBeNull()

  // The model word lists models and a way to add one: no effort, no mode.
  fireEvent.click(view.getByRole('button', { name: 'Model: Default model' }))
  expect(view.queryByRole('group', { name: 'Reasoning effort' })).toBeNull()
  expect(view.queryByRole('option', { name: /^Plan/ })).toBeNull()
  expect(view.getByRole('button', { name: 'Add model…' })).toBeTruthy()
  fireEvent.click(view.getByRole('option', { name: /Model One/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ model: 'm1' })

  // Effort is its own word; at the default it reads just "Effort".
  const effort = view.getByRole('button', { name: 'Reasoning effort: Default effort' })
  expect(effort.textContent).toBe('Effort')
  fireEvent.click(effort)
  fireEvent.click(view.getByRole('option', { name: /High effort/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ reasoningEffort: 'high' })

  // The mode is its own word too.
  fireEvent.click(view.getByRole('button', { name: 'Mode: Auto' }))
  fireEvent.click(view.getByRole('option', { name: /^Plan/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ mode: 'plan' })
})

it('names the chosen effort, and keeps the mode in view but fixed while a run is active', () => {
  const view = render(createElement(Composer, {
    settings: { ...settings, mode: 'plan', reasoningEffort: 'high' }, onSettingsChange: vi.fn(), models, defaultModelId: 'm1', commands: [],
    running: true, locked: true, modelLocked: false, onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  expect(view.getByRole('button', { name: 'Reasoning effort: High effort' }).hasAttribute('disabled')).toBe(false)
  expect(view.getByRole('button', { name: 'Model: Default model' }).hasAttribute('disabled')).toBe(false)
  expect(view.getByRole('button', { name: 'Mode: Plan' }).hasAttribute('disabled')).toBe(true)
})

it('has no effort word for a model without effort levels', () => {
  const view = render(createElement(Composer, {
    settings, onSettingsChange: vi.fn(), models: [{ ...models[0]!, reasoningEfforts: [] }], defaultModelId: 'm1', commands: [],
    running: false, locked: false, onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…',
  }))
  expect(view.queryByRole('button', { name: /^Reasoning effort:/ })).toBeNull()
})

it('puts the text on its own row above one bar of controls', () => {
  const view = render(createElement(Composer, {
    settings, onSettingsChange: vi.fn(), models, defaultModelId: 'm1', commands: [], running: false, locked: false,
    onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…', attachFile: async () => 'a.md',
  }))
  const bar = view.container.querySelector('.composer-bar')
  if (!bar) throw new Error('no composer bar')
  expect(bar.querySelector('textarea')).toBeNull()
  const names = [...bar.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
  expect(names).toEqual(['Attach files', 'Mode: Auto', 'Model: Default model', 'Reasoning effort: Default effort', 'Send'])
})

it('gives agent, access and approvals one header word each', () => {
  const onSettingsChange = vi.fn()
  const view = render(createElement(SessionControls, { settings: { ...settings, approvalMode: 'auto' }, onSettingsChange, locked: false }))
  expect(view.getByRole('button', { name: 'Agent: Work' })).toBeTruthy()
  fireEvent.click(view.getByRole('button', { name: 'Access: Read only' }))
  expect(view.queryByRole('option', { name: /Auto review/ })).toBeNull()
  fireEvent.click(view.getByRole('option', { name: /Workspace write/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ permission: 'workspace-write' })
  const approvals = view.getByRole('button', { name: 'Approvals: Auto review' })
  fireEvent.click(approvals)
  fireEvent.click(view.getByRole('option', { name: /Ask me/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ approvalMode: 'manual' })
})

it('folds the run settings into one button and a sheet of option lists on a narrow window', () => {
  const onSettingsChange = vi.fn()
  const view = render(createElement(SessionControls, { settings: { ...settings, permission: 'bypass' }, onSettingsChange, locked: true, accessLocked: false, sheet: true }))
  expect(view.queryByRole('button', { name: /^Access:/ })).toBeNull()
  const button = view.getByRole('button', { name: 'Session settings: Work, Full access' })
  expect(button.className).toContain('danger')
  fireEvent.click(button)
  const dialog = view.getByRole('dialog', { name: 'Session settings' })
  expect(within(dialog).getByRole('radiogroup', { name: 'Agent' })).toBeTruthy()
  // The agent can't change mid-run; access and approvals can.
  expect((within(dialog).getByRole('radio', { name: /Coding/ }) as HTMLButtonElement).disabled).toBe(true)
  expect(within(dialog).getByRole('radio', { name: /Full access/ }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(within(dialog).getByRole('radio', { name: /Workspace write/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ permission: 'workspace-write' })
  fireEvent.click(within(dialog).getByRole('radio', { name: /Auto review/ }))
  expect(onSettingsChange).toHaveBeenCalledWith({ approvalMode: 'auto' })
})
