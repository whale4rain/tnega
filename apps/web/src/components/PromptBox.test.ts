// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { CLIENT_COMMANDS } from '../lib/completion'
import { PromptBox } from './PromptBox'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function messageBox(view: { getByRole: (role: string, options: { name: string }) => HTMLElement }): HTMLTextAreaElement {
  const box = view.getByRole('textbox', { name: 'Message' })
  if (!(box instanceof HTMLTextAreaElement)) throw new Error('message box is not a textarea')
  return box
}

function type(textarea: HTMLTextAreaElement, value: string): void {
  fireEvent.change(textarea, { target: { value, selectionStart: value.length } })
  textarea.setSelectionRange(value.length, value.length)
  fireEvent.select(textarea)
}

it('completes commands, closes on Escape, reopens on typing and runs a typed-out command on Enter', () => {
  const onSubmit = vi.fn(() => true)
  const view = render(createElement(PromptBox, { commands: CLIENT_COMMANDS, onSubmit, placeholder: 'Reply…' }))
  const box = messageBox(view)
  type(box, '/')
  expect(view.getAllByRole('option')).toHaveLength(CLIENT_COMMANDS.length)
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(view.queryByRole('listbox')).toBeNull()
  type(box, '/comp')
  expect(view.getByRole('option', { name: /\/compact/ })).toBeTruthy()
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('/compact ')
  expect(onSubmit).not.toHaveBeenCalled()
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(onSubmit).toHaveBeenCalledWith('/compact', [])
})

it('drops an unsent draft when the conversation changes', () => {
  const view = render(createElement(PromptBox, { onSubmit: () => true, placeholder: 'Reply…', resetKey: 'session-a' }))
  const box = messageBox(view)
  type(box, 'Half a thought')
  // The same conversation keeps the draft: a re-render is not a switch.
  view.rerender(createElement(PromptBox, { onSubmit: () => true, placeholder: 'Reply…', resetKey: 'session-a' }))
  expect(box.value).toBe('Half a thought')
  view.rerender(createElement(PromptBox, { onSubmit: () => true, placeholder: 'Reply…', resetKey: 'session-b' }))
  expect(box.value).toBe('')
})

it('inserts @ file mentions from the workspace search', async () => {
  vi.useFakeTimers()
  const searchFiles = vi.fn(async () => ['outputs/q2-summary.xlsx', 'notes.md'])
  const view = render(createElement(PromptBox, { searchFiles, onSubmit: () => true, placeholder: 'Reply…' }))
  const box = messageBox(view)
  type(box, 'compare @q2')
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  expect(searchFiles).toHaveBeenCalledWith('q2')
  expect(view.getByRole('listbox', { name: 'Workspace files' })).toBeTruthy()
  fireEvent.keyDown(box, { key: 'Tab' })
  expect(box.value).toBe('compare @outputs/q2-summary.xlsx ')
})

it('completes command arguments through the given source', async () => {
  const completeArgument = vi.fn(async () => [{ value: 'gpt-x', label: 'GPT X', detail: 'gpt-x' }])
  const view = render(createElement(PromptBox, { commands: CLIENT_COMMANDS, completeArgument, onSubmit: () => true, placeholder: 'Reply…' }))
  const box = messageBox(view)
  type(box, '/model g')
  expect(await view.findByRole('option', { name: /GPT X/ })).toBeTruthy()
  expect(completeArgument).toHaveBeenCalledWith('/model', 'g')
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(box.value).toBe('/model gpt-x ')
})

it('allows asynchronous messages, interruption and independent stop while running', async () => {
  const onSubmit = vi.fn(() => true)
  const onInterruptSubmit = vi.fn(() => true)
  const onStop = vi.fn()
  const view = render(createElement(PromptBox, {
    running: true, allowWhileRunning: true, onSubmit, onInterruptSubmit, onStop, placeholder: 'Reply…',
  }))
  const box = messageBox(view)
  type(box, 'Keep investigating')
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }) })
  expect(onSubmit).toHaveBeenCalledWith('Keep investigating', [])
  expect(onInterruptSubmit).not.toHaveBeenCalled()
  expect(box.value).toBe('')
  type(box, 'Change direction now')
  await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Interrupt and send' })) })
  expect(onInterruptSubmit).toHaveBeenCalledWith('Change direction now', [])
  expect(box.value).toBe('')
  fireEvent.click(view.getByRole('button', { name: 'Stop' }))
  fireEvent.keyDown(box, { key: 'Escape' })
  expect(onStop).toHaveBeenCalledTimes(2)
})

it('keeps the session stop-only behavior unless sending while running is enabled', async () => {
  const onSubmit = vi.fn(() => true)
  const onStop = vi.fn()
  const view = render(createElement(PromptBox, { running: true, onSubmit, onStop, placeholder: 'Reply…' }))
  type(messageBox(view), 'Later')
  await act(async () => { fireEvent.keyDown(messageBox(view), { key: 'Enter' }) })
  expect(onSubmit).not.toHaveBeenCalled()
  expect(view.queryByRole('button', { name: 'Send' })).toBeNull()
  fireEvent.click(view.getByRole('button', { name: 'Stop' }))
  expect(onStop).toHaveBeenCalledOnce()
})

it('shows send, not stop, in an empty single-control box while nothing runs', () => {
  const props = { allowWhileRunning: true, inline: true, onSubmit: vi.fn(() => true), onStop: vi.fn(), placeholder: 'Message…' }
  const idle = render(createElement(PromptBox, { ...props, running: false }))
  expect(idle.queryByRole('button', { name: 'Stop' })).toBeNull()
  expect((idle.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
  idle.unmount()
  const busy = render(createElement(PromptBox, { ...props, running: true }))
  expect(busy.getByRole('button', { name: 'Stop' })).toBeTruthy()
  expect(busy.queryByRole('button', { name: 'Send' })).toBeNull()
  type(messageBox(busy), 'More context')
  expect(busy.queryByRole('button', { name: 'Stop' })).toBeNull()
  expect(busy.getByRole('button', { name: 'Send' })).toBeTruthy()
})

it('saves a dropped document into the workspace and names its path in the message', async () => {
  let finish: (path: string) => void = () => {}
  const attachFile = vi.fn<(file: File) => Promise<string>>(() => new Promise<string>(resolve => { finish = resolve }))
  const onSubmit = vi.fn(() => true)
  const view = render(createElement(PromptBox, { onSubmit, placeholder: 'Reply…', acceptImages: true, attachFile }))
  const box = messageBox(view)
  const doc = new File(['# Brief'], 'brief.md', { type: 'text/markdown' })
  const area = box.closest('.composer-box')
  if (!area) throw new Error('no composer box')
  fireEvent.drop(area, { dataTransfer: { files: [doc], types: ['Files'], items: [] } })
  expect(attachFile).toHaveBeenCalledWith(doc)
  // Sending waits until the file is saved.
  expect(view.getByRole('status', { name: 'Attaching brief.md' })).toBeTruthy()
  expect(view.getByRole('button', { name: 'Send' }).hasAttribute('disabled')).toBe(true)
  await act(async () => finish('.tnega/uploads/brief.md'))
  type(box, 'Summarise this')
  fireEvent.keyDown(box, { key: 'Enter' })
  await act(async () => {})
  expect(onSubmit).toHaveBeenCalledWith('[Attached file: .tnega/uploads/brief.md]\n\nSummarise this', [])
  expect(view.queryByText('brief.md')).toBeNull()
})

it('keeps a file that could not be saved out of the message and says so', async () => {
  const attachFile = vi.fn(async () => { throw new Error('disk full') })
  const onSubmit = vi.fn(() => true)
  const view = render(createElement(PromptBox, { onSubmit, placeholder: 'Reply…', attachFile }))
  const box = messageBox(view)
  fireEvent.paste(box, { clipboardData: { files: [new File(['x'], 'data.csv', { type: 'text/csv' })], items: [] } })
  await act(async () => {})
  expect(view.getByText('data.csv · not attached')).toBeTruthy()
  type(box, 'Hello')
  fireEvent.keyDown(box, { key: 'Enter' })
  await act(async () => {})
  expect(onSubmit).toHaveBeenCalledWith('Hello', [])
})

it('carries a markdown list on with Shift+Enter and paints it under the text', () => {
  const onSubmit = vi.fn(() => true)
  const view = render(createElement(PromptBox, { onSubmit, placeholder: 'Reply…' }))
  const box = messageBox(view)
  type(box, '1. first')
  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
  expect(box.value).toBe('1. first\n2. ')
  expect(onSubmit).not.toHaveBeenCalled()
  expect(view.container.querySelector('.composer-highlight .md-marker')?.textContent).toBe('1. ')
  // Shift+Enter on the empty item ends the list; Enter still sends.
  box.setSelectionRange(box.value.length, box.value.length)
  fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
  expect(box.value).toBe('1. first\n')
  fireEvent.keyDown(box, { key: 'Enter' })
  expect(onSubmit).toHaveBeenCalledWith('1. first', [])
})

it('keeps an unsent draft with its conversation and drops it once sent', async () => {
  const onSubmit = vi.fn(() => true)
  const props = { onSubmit, placeholder: 'Reply…' }
  const view = render(createElement(PromptBox, { ...props, resetKey: 'draft-a' }))
  type(messageBox(view), 'half a thought')
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'draft-b' }))
  expect(messageBox(view).value).toBe('')
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'draft-a' }))
  expect(messageBox(view).value).toBe('half a thought')

  await act(async () => { fireEvent.keyDown(messageBox(view), { key: 'Enter' }) })
  expect(onSubmit).toHaveBeenCalledWith('half a thought', [])
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'draft-b' }))
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'draft-a' }))
  expect(messageBox(view).value).toBe('')
})

it('keeps a draft edited while an earlier send from the same conversation is still settling', async () => {
  let settle: (value: boolean) => void = () => {}
  const onSubmit = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve }))
  const props = { onSubmit, placeholder: 'Reply…' }
  const view = render(createElement(PromptBox, { ...props, resetKey: 'pending-a' }))
  type(messageBox(view), 'first')
  fireEvent.keyDown(messageBox(view), { key: 'Enter' })
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'pending-b' }))
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'pending-a' }))
  type(messageBox(view), 'second thought')
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'pending-b' }))
  await act(async () => { settle(true) })
  view.rerender(createElement(PromptBox, { ...props, resetKey: 'pending-a' }))
  expect(messageBox(view).value).toBe('second thought')
})

it('keeps text typed in the same conversation while a send is still settling', async () => {
  let settle: (value: boolean) => void = () => {}
  const onSubmit = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve }))
  const view = render(createElement(PromptBox, { onSubmit, placeholder: 'Reply…', resetKey: 'typing-a' }))
  type(messageBox(view), 'first')
  fireEvent.keyDown(messageBox(view), { key: 'Enter' })
  type(messageBox(view), 'first, and more')
  await act(async () => { settle(true) })
  expect(messageBox(view).value).toBe('first, and more')
})

it('does not call getComputedStyle on every keystroke while typing', async () => {
  const spy = vi.spyOn(window, 'getComputedStyle')
  const view = render(createElement(PromptBox, { onSubmit: () => true, placeholder: 'Reply…' }))
  const box = messageBox(view)
  Object.defineProperty(box, 'clientWidth', { value: 400, configurable: true })
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
  const afterMount = spy.mock.calls.length
  type(box, 'a')
  type(box, 'ab')
  type(box, 'abc')
  type(box, 'abcd')
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)) })
  expect(spy.mock.calls.length).toBe(afterMount)
  spy.mockRestore()
})
