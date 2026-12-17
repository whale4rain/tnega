// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const audio = vi.hoisted(() => ({
  events: undefined as undefined | { onSpeechStart: () => void; onUtterance: (samples: Float32Array) => void },
  stopped: 0,
  played: 0,
  silenced: 0,
}))

vi.mock('@tnega/voice-client', async importOriginal => {
  const original = await importOriginal<typeof import('@tnega/voice-client')>()
  class Listener {
    muted = false
    guarded = false
    constructor(events: { onSpeechStart: () => void; onUtterance: (samples: Float32Array) => void }) { audio.events = events }
    async start(): Promise<void> {}
    async stop(): Promise<void> { audio.stopped++ }
  }
  class Player {
    async unlock(): Promise<void> {}
    async play(): Promise<void> { audio.played++ }
    stop(): void { audio.silenced++ }
    async close(): Promise<void> {}
  }
  return { ...original, Listener, Player }
})

const calls = vi.hoisted(() => ({ transcribe: vi.fn(), turn: vi.fn(), speak: vi.fn() }))
vi.mock('../lib/api', async importOriginal => {
  const original = await importOriginal<typeof import('../lib/api')>()
  return { ...original, transcribe: calls.transcribe, streamVoiceTurn: calls.turn, speak: calls.speak }
})

const { VoiceMode } = await import('./VoiceMode')

function pcm(): { sampleRate: number; body: ReadableStream<Uint8Array> } {
  return { sampleRate: 24_000, body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([0, 64])); controller.close() } }) }
}

beforeEach(() => {
  audio.events = undefined
  audio.stopped = 0
  audio.played = 0
  audio.silenced = 0
  calls.transcribe.mockReset().mockResolvedValue({ text: 'Fix the failing tests' })
  calls.speak.mockReset().mockImplementation(async () => pcm())
  calls.turn.mockReset()
})
afterEach(cleanup)

it('hears, answers out loud, and hands real work to the agent', async () => {
  calls.turn.mockImplementation(async (_workspace: string, _request: unknown, onEvent: (event: unknown) => void) => {
    onEvent({ type: 'voice/handoff', task: 'Fix the failing tests in packages/voice.' })
    onEvent({ type: 'voice/done' })
  })
  const onHandOff = vi.fn()
  const view = render(createElement(VoiceMode, { workspace: '/w', session: 's1', running: false, onHandOff, onEnd: vi.fn() }))
  await waitFor(() => expect(audio.events).toBeDefined())
  act(() => audio.events?.onUtterance(new Float32Array(1600)))
  await waitFor(() => expect(onHandOff).toHaveBeenCalledWith('Fix the failing tests in packages/voice.'))
  expect(calls.turn.mock.calls[0]?.[1]).toMatchObject({ turns: [{ role: 'user', content: 'Fix the failing tests' }], session: 's1', running: false })
  // With no words of its own, the talker still says it is on it.
  await waitFor(() => expect(calls.speak).toHaveBeenCalledWith('/w', 'On it.', expect.any(AbortSignal)))
  expect(view.getByText('Fix the failing tests')).toBeTruthy()
})

it('says how the handed-off work went when the agent finishes', async () => {
  calls.turn.mockImplementationOnce(async (_w: string, _r: unknown, onEvent: (event: unknown) => void) => {
    onEvent({ type: 'voice/handoff', task: 'Fix it.' })
  }).mockImplementationOnce(async (_w: string, _r: unknown, onEvent: (event: unknown) => void) => {
    onEvent({ type: 'voice/delta', text: 'All three tests pass now.' })
  })
  const props = { workspace: '/w', session: 's1', onHandOff: vi.fn(), onEnd: vi.fn() }
  const view = render(createElement(VoiceMode, { ...props, running: false }))
  await waitFor(() => expect(audio.events).toBeDefined())
  act(() => audio.events?.onUtterance(new Float32Array(1600)))
  await waitFor(() => expect(props.onHandOff).toHaveBeenCalled())
  view.rerender(createElement(VoiceMode, { ...props, running: true }))
  view.rerender(createElement(VoiceMode, { ...props, running: false }))
  await waitFor(() => expect(calls.turn.mock.calls[1]?.[1]).toMatchObject({ report: true, session: 's1' }))
  await waitFor(() => expect(calls.speak).toHaveBeenCalledWith('/w', 'All three tests pass now.', expect.any(AbortSignal)))
})

it('stops talking the moment the person speaks, and End lets go of the microphone', async () => {
  const onEnd = vi.fn()
  const view = render(createElement(VoiceMode, { workspace: '/w', running: false, onHandOff: vi.fn(), onEnd }))
  await waitFor(() => expect(audio.events).toBeDefined())
  act(() => audio.events?.onSpeechStart())
  expect(audio.silenced).toBeGreaterThan(0)
  fireEvent.click(view.getByRole('button', { name: 'End voice mode' }))
  expect(onEnd).toHaveBeenCalled()
  view.unmount()
  expect(audio.stopped).toBe(1)
})
