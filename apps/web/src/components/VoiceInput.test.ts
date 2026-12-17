// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HostContext } from '../lib/host'

const recorder = vi.hoisted(() => ({
  started: 0,
  released: 0,
  finishedWith: [] as number[],
  pieces: 1,
}))

vi.mock('@tnega/voice-client', async importOriginal => {
  const original = await importOriginal<typeof import('@tnega/voice-client')>()
  class Recording {
    readonly startedAt = Date.now()
    async start(): Promise<void> { recorder.started++ }
    level(): number { return 0.5 }
    async finish(maxSeconds: number): Promise<Blob[]> {
      recorder.finishedWith.push(maxSeconds)
      return Array.from({ length: recorder.pieces }, () => new Blob(['RIFF'], { type: 'audio/wav' }))
    }
    async release(): Promise<void> { recorder.released++ }
  }
  return { ...original, Recording }
})

const speech = vi.hoisted(() => ({
  status: vi.fn(),
  transcribe: vi.fn(),
}))

vi.mock('../lib/api', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/api')>()
  return { ...original, api: { ...original.api, speechStatus: speech.status }, transcribe: speech.transcribe }
})

const { VoiceInput } = await import('./VoiceInput')
const { Composer } = await import('./Composer')

const ready = { provider: 'deepseek', label: 'DeepSeek', ready: true, limits: { maxSeconds: 120, maxBytes: 8 << 20, formats: ['audio/wav'] } }

beforeEach(() => {
  recorder.started = 0
  recorder.released = 0
  recorder.finishedWith = []
  recorder.pieces = 1
  speech.status.mockReset().mockResolvedValue(ready)
  speech.transcribe.mockReset().mockResolvedValue({ text: 'Check the build.' })
})
afterEach(cleanup)

it('records, and Done puts the words into the draft without sending', async () => {
  const onText = vi.fn()
  const view = render(createElement(VoiceInput, { workspace: '/w', onText }))
  fireEvent.click(view.getByRole('button', { name: 'Dictate' }))
  await view.findByRole('group', { name: 'Dictation' })
  expect(recorder.started).toBe(1)
  fireEvent.click(view.getByRole('button', { name: 'Done dictating' }))
  await waitFor(() => expect(onText).toHaveBeenCalledWith('Check the build.'))
  expect(recorder.finishedWith).toEqual([120])
  expect(speech.transcribe).toHaveBeenCalledWith('/w', expect.any(Blob), expect.any(AbortSignal))
  expect(view.getByRole('button', { name: 'Dictate' })).toBeTruthy()
})

it('sends a long recording piece by piece and joins the text', async () => {
  recorder.pieces = 2
  speech.transcribe.mockResolvedValueOnce({ text: 'First part' }).mockResolvedValueOnce({ text: 'and the rest.' })
  const onText = vi.fn()
  const view = render(createElement(VoiceInput, { workspace: '/w', onText }))
  fireEvent.click(view.getByRole('button', { name: 'Dictate' }))
  fireEvent.click(await view.findByRole('button', { name: 'Done dictating' }))
  await waitFor(() => expect(onText).toHaveBeenCalledWith('First part and the rest.'))
})

it('says what to do when there is no key, before touching the microphone', async () => {
  speech.status.mockResolvedValue({ ...ready, ready: false, reason: 'no-key' })
  const view = render(createElement(VoiceInput, { workspace: '/w', onText: vi.fn() }))
  fireEvent.click(view.getByRole('button', { name: 'Dictate' }))
  expect((await view.findByRole('status')).textContent).toMatch(/needs a DeepSeek API key/)
  expect(recorder.started).toBe(0)
})

it('Cancel and Escape throw the recording away and let go of the microphone', async () => {
  const onText = vi.fn()
  const view = render(createElement(VoiceInput, { workspace: '/w', onText }))
  fireEvent.click(view.getByRole('button', { name: 'Dictate' }))
  fireEvent.click(await view.findByRole('button', { name: 'Cancel' }))
  expect(recorder.released).toBe(1)
  fireEvent.click(view.getByRole('button', { name: 'Dictate' }))
  await view.findByRole('group', { name: 'Dictation' })
  act(() => { fireEvent.keyDown(window, { key: 'Escape' }) })
  expect(recorder.released).toBe(2)
  expect(onText).not.toHaveBeenCalled()
  expect(speech.transcribe).not.toHaveBeenCalled()
})

it('shows the microphone in the composer only when the host offers speech', async () => {
  const props = {
    settings: { agentType: 'work' as const, permission: 'read-only' as const, approvalMode: 'manual' as const, reasoningEffort: 'default' as const },
    onSettingsChange: vi.fn(), models: [], commands: [], running: false, locked: false,
    onSubmit: () => true, onStop: () => {}, placeholder: 'Reply…', workspace: '/w',
  }
  const host = (speechOn: boolean) => ({ server: false, features: { folderPicker: true, folderList: false, terminal: true, browser: true, signIn: false, speech: speechOn } })
  const off = render(createElement(HostContext.Provider, { value: host(false) }, createElement(Composer, props)))
  expect(off.queryByRole('button', { name: 'Dictate' })).toBeNull()
  off.unmount()
  const on = render(createElement(HostContext.Provider, { value: host(true) }, createElement(Composer, props)))
  fireEvent.click(on.getByRole('button', { name: 'Dictate' }))
  await on.findByRole('group', { name: 'Dictation' })
  fireEvent.click(on.getByRole('button', { name: 'Done dictating' }))
  await waitFor(() => {
    const box = on.getByRole('textbox', { name: 'Message' })
    expect(box instanceof HTMLTextAreaElement ? box.value : '').toBe('Check the build.')
  })
})
