import { Mic } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, SpeechRequestError, transcribe } from '../lib/api'
import { joinTranscripts, Recording, RecordingError, type RecordingFailure } from '@tnega/voice-client'
import type { SpeechFailureCode } from '../lib/types'

type State =
  | { kind: 'idle'; note?: string }
  | { kind: 'starting' }
  | { kind: 'recording' }
  | { kind: 'transcribing'; progress?: { done: number; total: number } }

const CAPTURE_NOTES: Record<RecordingFailure, string> = {
  unavailable: 'This browser can’t record here.',
  permission: 'Microphone access is blocked. Allow it in your browser or system settings.',
  'no-device': 'No microphone found.',
  empty: 'Nothing was recorded.',
  interrupted: 'The microphone stopped. Try again.',
}

export const SPEECH_NOTES: Record<SpeechFailureCode, string> = {
  'no-key': 'Dictation needs a DeepSeek API key. Add one in Settings, Models.',
  'bad-key': 'DeepSeek refused the API key. Check it in Settings, Models.',
  'no-balance': 'Your DeepSeek balance is too low to dictate.',
  busy: 'DeepSeek is busy. Try again in a moment.',
  'too-long': 'That recording was too long to read.',
  'bad-audio': 'DeepSeek couldn’t read that recording.',
  unavailable: 'Speech recognition isn’t available right now.',
}

/** Bars in the level meter; the newest is on the right. */
const BARS = 16

function clock(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

function failureNote(error: unknown): string {
  if (error instanceof RecordingError) return CAPTURE_NOTES[error.kind]
  if (error instanceof SpeechRequestError) return SPEECH_NOTES[error.code]
  return error instanceof Error && error.message ? `Couldn’t transcribe: ${error.message}` : 'Couldn’t transcribe.'
}

/**
 * The composer's microphone (app.md, "Composer"): click to record, Done puts
 * the words into the draft, Cancel or Escape throws the recording away.
 * Nothing is sent by itself, and the audio is never saved.
 */
export function VoiceInput({ workspace, onText, disabled = false }: {
  /** The host that serves this workspace does the recognition. */
  workspace: string
  /** Put the recognised text into the draft. */
  onText: (text: string) => void
  disabled?: boolean
}) {
  const [state, setState] = useState<State>({ kind: 'idle' })
  const [levels, setLevels] = useState<number[]>(() => Array.from({ length: BARS }, () => 0))
  const [elapsed, setElapsed] = useState(0)
  const recording = useRef<Recording | undefined>(undefined)
  const work = useRef<AbortController | undefined>(undefined)
  const maxSeconds = useRef(120)
  const onTextRef = useRef(onText)
  onTextRef.current = onText

  const reset = useCallback((note?: string) => {
    work.current?.abort()
    work.current = undefined
    const current = recording.current
    recording.current = undefined
    void current?.release()
    setState(note ? { kind: 'idle', note } : { kind: 'idle' })
  }, [])

  // Let go of the microphone when the composer goes away or moves to another workspace.
  useEffect(() => () => reset(), [reset, workspace])

  useEffect(() => {
    if (state.kind !== 'recording') return
    let frame = 0
    let last = 0
    const tick = (now: number) => {
      const current = recording.current
      if (current && now - last > 70) {
        last = now
        const level = current.level()
        setLevels(previous => [...previous.slice(1), level])
        setElapsed(Date.now() - current.startedAt)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [state.kind])

  useEffect(() => {
    if (state.kind !== 'starting' && state.kind !== 'recording' && state.kind !== 'transcribing') return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        reset()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [state.kind, reset])

  const start = async () => {
    setState({ kind: 'starting' })
    const controller = new AbortController()
    work.current = controller
    try {
      const status = await api.speechStatus(workspace, controller.signal)
      if (controller.signal.aborted) return
      if (!status.ready) {
        reset(SPEECH_NOTES[status.reason ?? 'unavailable'])
        return
      }
      maxSeconds.current = status.limits.maxSeconds
      const next = new Recording()
      recording.current = next
      await next.start(() => reset(CAPTURE_NOTES.interrupted))
      if (controller.signal.aborted || recording.current !== next) return
      setLevels(Array.from({ length: BARS }, () => 0))
      setElapsed(0)
      setState({ kind: 'recording' })
    } catch (error) {
      if (!controller.signal.aborted) reset(failureNote(error))
    }
  }

  const finish = async () => {
    const current = recording.current
    const controller = work.current
    if (!current || !controller) return
    setState({ kind: 'transcribing' })
    try {
      const pieces = await current.finish(maxSeconds.current)
      if (controller.signal.aborted) return
      const texts: string[] = []
      // One at a time: the recognizer limits how many recordings are in flight.
      for (const [index, piece] of pieces.entries()) {
        if (controller.signal.aborted) return
        if (pieces.length > 1) {
          setState({ kind: 'transcribing', progress: { done: index + 1, total: pieces.length } })
        }
        texts.push((await transcribe(workspace, piece, controller.signal)).text)
      }
      if (controller.signal.aborted) return
      const text = joinTranscripts(texts)
      recording.current = undefined
      work.current = undefined
      if (text) {
        onTextRef.current(text)
        setState({ kind: 'idle' })
      } else {
        setState({ kind: 'idle', note: 'No speech was heard.' })
      }
    } catch (error) {
      if (!controller.signal.aborted) reset(failureNote(error))
    }
  }

  if (state.kind === 'recording' || state.kind === 'transcribing') {
    const transcribing = state.kind === 'transcribing'
    const label = transcribing
      ? (state.progress ? `Transcribing ${state.progress.done}/${state.progress.total}` : 'Transcribing')
      : undefined
    return (
      <div className="voice-strip" role="group" aria-label="Dictation" onClick={event => event.stopPropagation()}>
        <span className={`voice-meter${transcribing ? ' is-idle' : ''}`} aria-hidden>
          {levels.map((level, index) => <span key={index} style={{ transform: `scaleY(${Math.max(0.12, level)})` }} />)}
        </span>
        <span className="voice-clock" role="status">
          {label ? <>{label}<span className="status-dots" aria-hidden /></> : clock(elapsed)}
        </span>
        <button type="button" className="button ghost small" onClick={() => reset()}>Cancel</button>
        <button type="button" className="button primary small" onClick={() => void finish()} disabled={transcribing} aria-busy={transcribing || undefined} aria-label="Done dictating">Done</button>
      </div>
    )
  }
  const starting = state.kind === 'starting'
  return (
    <>
      {state.kind === 'idle' && state.note && <span className="voice-note" role="status" title={state.note}>{state.note}</span>}
      <button
        type="button"
        className={`composer-attach voice-button${starting ? ' is-starting' : ''}`}
        aria-label="Dictate"
        title="Dictate"
        aria-busy={starting || undefined}
        disabled={disabled || starting}
        onClick={event => {
          event.stopPropagation()
          void start()
        }}
      >
        <Mic size={17} strokeWidth={2} />
      </button>
    </>
  )
}
