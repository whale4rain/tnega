import { useEffect, useRef, useState } from 'react'
import { SpeechRequestError, speak, streamVoiceTurn, transcribe } from '../lib/api'
import { encodeWav } from '../lib/dictation'
import { Listener, pcmToFloat, Player, takeClauses } from '../lib/voice-mode'
import { SPEECH_NOTES } from './VoiceInput'

/** What voice mode is doing; shown as the meter and captions, never as a status word. */
export type VoicePhase = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking'

interface Turn { role: 'user' | 'assistant'; content: string }

/** Said when the talker hands work off without words of its own. */
const HANDED_OFF = 'On it.'

function failure(error: unknown): string {
  if (error instanceof SpeechRequestError) return SPEECH_NOTES[error.code]
  if (error instanceof DOMException && error.name === 'NotAllowedError') return 'Microphone access is blocked. Allow it in your browser or system settings.'
  return error instanceof Error && error.message ? error.message : 'Something went wrong.'
}

/**
 * Voice mode (docs/plans/voice.md): a band on top of the composer while you
 * talk with tnega out loud. A fast talker answers at once and hands real work
 * to the session's agent as an ordinary message (`onHandOff`); when that work
 * finishes, the talker says how it went. Talking over tnega stops it.
 */
export function VoiceMode({ workspace, session, running, onHandOff, onEnd }: {
  workspace: string
  session?: string | undefined
  /** The session's agent is working. */
  running: boolean
  /** Send real work to the agent, as the person's next message. */
  onHandOff: (task: string) => void
  onEnd: () => void
}) {
  const [phase, setPhase] = useState<VoicePhase>('starting')
  const [heard, setHeard] = useState('')
  const [said, setSaid] = useState('')
  const [note, setNote] = useState('')
  const [muted, setMuted] = useState(false)
  const [level, setLevel] = useState(0)
  const listener = useRef<Listener | undefined>(undefined)
  const player = useRef(new Player())
  const turn = useRef<AbortController | undefined>(undefined)
  const turns = useRef<Turn[]>([])
  const handedOff = useRef(false)
  const props = useRef({ workspace, session, running, onHandOff })
  props.current = { workspace, session, running, onHandOff }

  /** Stop whatever tnega is saying or thinking. */
  const interrupt = () => {
    turn.current?.abort()
    turn.current = undefined
    player.current.stop()
    if (listener.current) listener.current.guarded = false
  }

  /** Ask the talker, and speak its words clause by clause as they stream in. */
  const talk = async (request: { report?: boolean }) => {
    interrupt()
    const controller = new AbortController()
    turn.current = controller
    const { workspace: ws, session: id, running: busy } = props.current
    setPhase('thinking')
    setSaid('')
    let text = ''
    let pending = ''
    let spoken = false
    let queue: Promise<void> = Promise.resolve()
    const say = (clause: string) => {
      spoken = true
      // Synthesis starts now; playback waits its turn.
      const audio = speak(ws, clause, controller.signal)
      queue = queue.then(async () => {
        const { sampleRate, body } = await audio
        if (controller.signal.aborted) return
        setPhase('speaking')
        if (listener.current) listener.current.guarded = true
        const reader = body.getReader()
        let carry: Uint8Array | undefined
        let last: Promise<void> = Promise.resolve()
        for (;;) {
          const { done, value } = await reader.read()
          if (done || controller.signal.aborted) break
          const decoded = pcmToFloat(value, carry)
          carry = decoded.carry
          if (decoded.samples.length) last = player.current.play(decoded.samples, sampleRate)
        }
        await last
      })
    }
    try {
      await streamVoiceTurn(ws, {
        turns: turns.current,
        ...(id ? { session: id } : {}),
        running: busy,
        ...(request.report ? { report: true } : {}),
      }, event => {
        if (controller.signal.aborted) return
        if (event.type === 'voice/delta') {
          text += event.text
          setSaid(text)
          const { clauses, rest } = takeClauses(pending + event.text)
          pending = rest
          for (const clause of clauses) say(clause)
        } else if (event.type === 'voice/handoff') {
          handedOff.current = true
          props.current.onHandOff(event.task)
        } else if (event.type === 'voice/error') {
          setNote(event.message)
        }
      }, controller.signal)
      for (const clause of takeClauses(pending, true).clauses) say(clause)
      if (!spoken && handedOff.current && !request.report) {
        text = HANDED_OFF
        setSaid(text)
        say(text)
      }
      if (text) turns.current = [...turns.current, { role: 'assistant' as const, content: text }].slice(-24)
      await queue
    } catch (error) {
      if (!controller.signal.aborted) setNote(failure(error))
    } finally {
      if (turn.current === controller) {
        turn.current = undefined
        if (listener.current) listener.current.guarded = false
        setPhase('listening')
      }
    }
  }

  const heardUtterance = async (samples: Float32Array) => {
    const controller = new AbortController()
    turn.current = controller
    setPhase('thinking')
    try {
      const { text } = await transcribe(props.current.workspace, new Blob([encodeWav(samples)], { type: 'audio/wav' }), controller.signal)
      if (controller.signal.aborted) return
      if (!text.trim()) {
        setPhase('listening')
        return
      }
      setHeard(text)
      setNote('')
      turns.current = [...turns.current, { role: 'user' as const, content: text }].slice(-24)
      await talk({})
    } catch (error) {
      if (!controller.signal.aborted) {
        setNote(failure(error))
        setPhase('listening')
      }
    }
  }
  const onUtterance = useRef(heardUtterance)
  onUtterance.current = heardUtterance

  useEffect(() => {
    let cancelled = false
    const current = player.current
    const next = new Listener({
      onSpeechStart: () => {
        // Talking over tnega stops it at once.
        interrupt()
        setPhase('hearing')
      },
      onUtterance: samples => void onUtterance.current(samples),
      onLevel: value => setLevel(value),
    })
    listener.current = next
    void current.unlock()
    next.start().then(() => {
      if (!cancelled) setPhase('listening')
    }, (error: unknown) => {
      if (!cancelled) setNote(failure(error))
    })
    return () => {
      cancelled = true
      turn.current?.abort()
      void next.stop()
      void current.close()
      listener.current = undefined
    }
    // Voice mode lives as long as the band; the workspace and session are read when used.
  }, [])

  // When the work handed off finishes, say how it went.
  const wasRunning = useRef(running)
  useEffect(() => {
    if (wasRunning.current && !running && handedOff.current) {
      handedOff.current = false
      void talk({ report: true })
    }
    wasRunning.current = running
  }, [running])

  useEffect(() => {
    if (listener.current) listener.current.muted = muted
  }, [muted])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onEnd()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onEnd])

  const working = phase === 'thinking' || (running && phase === 'listening')
  const bars = [0.6, 1, 0.8, 1, 0.6].map(weight => Math.max(0.15, Math.min(1, level * 6 * weight)))
  return (
    <div className="voice-band" role="region" aria-label="Voice mode">
      <div className="voice-band-signal" aria-hidden>
        {working
          ? <span className="signal signal-working"><span className="signal-dot" /></span>
          : <span className={`voice-orb${phase === 'speaking' ? ' is-speaking' : ''}${muted ? ' is-muted' : ''}`}>
              {bars.map((scale, index) => <span key={index} style={{ transform: `scaleY(${phase === 'speaking' ? 0.6 : muted ? 0.15 : scale})` }} />)}
            </span>}
      </div>
      <div className="voice-captions" aria-live="polite">
        {heard && <p className="voice-heard">{heard}</p>}
        <p className="voice-said">{said || (phase === 'starting' ? 'Starting the microphone…' : muted ? 'Muted.' : running ? 'tnega is working on it. Ask anything meanwhile.' : 'Go ahead, I’m listening.')}</p>
        {note && <p className="voice-note" role="status">{note}</p>}
      </div>
      <div className="voice-band-actions">
        <button type="button" className="button ghost small" aria-pressed={muted} onClick={() => setMuted(value => !value)}>{muted ? 'Unmute' : 'Mute'}</button>
        <button type="button" className="button secondary small" aria-label="End voice mode" onClick={onEnd}>End</button>
      </div>
    </div>
  )
}
