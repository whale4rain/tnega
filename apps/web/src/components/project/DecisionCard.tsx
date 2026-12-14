import { useState } from 'react'
import type { UserDecision } from '../../lib/project-types'
import { StatusWord } from '../StatusWord'

/**
 * A decision only the user can make, asked by the coordinator with `ask_user`.
 * It sits above the composer like a permission request, the one place the
 * project asks for the user on its own. Picking an option sends it back to the
 * coordinator as the user's own message.
 */
export function DecisionCard({ decision, threadLabel, onAnswer, onOpenThread }: {
  decision: UserDecision
  /** The label of the thread it is about, when it is about one. */
  threadLabel?: string | undefined
  onAnswer: (choice: number) => Promise<void>
  onOpenThread?: ((threadId: string) => void) | undefined
}) {
  const [sending, setSending] = useState<number | undefined>(undefined)
  const pick = async (choice: number) => {
    setSending(choice)
    try {
      await onAnswer(choice)
    } finally {
      setSending(undefined)
    }
  }
  return (
    <div className="approval-card decision-card" role="group" aria-label={`Decision: ${decision.question}`}>
      <div className="approval-head">
        <StatusWord kind="you" />
        {decision.threadId && threadLabel && (
          <button type="button" className="decision-thread" onClick={() => decision.threadId && onOpenThread?.(decision.threadId)}>
            {threadLabel}
          </button>
        )}
      </div>
      <p className="approval-ask">{decision.question}</p>
      <div className="decision-options">
        {decision.options.map((option, index) => {
          const recommended = index === decision.recommended
          return (
            <button
              key={option.label}
              type="button"
              className={`decision-option${recommended ? ' recommended' : ''}`}
              aria-label={recommended ? `${option.label}, recommended. ${option.consequence}` : `${option.label}. ${option.consequence}`}
              disabled={sending !== undefined}
              onClick={() => void pick(index)}
            >
              <span className="decision-option-head">
                <span className="decision-option-label">{option.label}</span>
                {recommended && <span className="decision-option-tag">Recommended</span>}
              </span>
              <span className="decision-option-consequence">{option.consequence}</span>
            </button>
          )
        })}
      </div>
      {decision.reason && <p className="decision-reason">{decision.reason}</p>}
    </div>
  )
}
