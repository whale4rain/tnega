import { AttentionError, MAX_CONSEQUENCE_CHARS, MAX_LABEL_CHARS, MAX_QUESTION_CHARS } from '@tnega/attention'
import type { Context } from '@tnega/core'

function fields(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('tool input must be an object')
  }
  return input as Record<string, unknown>
}

function optionsOf(value: unknown): { label: string; consequence: string }[] {
  if (!Array.isArray(value)) throw new AttentionError('options must be an array', 'ATTENTION_INVALID')
  return value.map(option => {
    const entry = fields(option)
    return { label: String(entry.label ?? ''), consequence: String(entry.consequence ?? '') }
  })
}

/**
 * The coordinator's tools for the user's attention: `ask_user` puts a
 * decision card in front of them, `close_decision` closes one when the answer
 * came in words or the question stopped mattering.
 */
export const toolAttention = {
  name: 'tool-attention',
  inject: ['attention', 'tools'],
  apply(ctx: Context): void {
    const attention = ctx.attention

    ctx.tools.register({
      schema: {
        name: 'ask_user',
        description: `Put a decision only the user can make in front of them as a card: one question, 2 to 4 options, one recommended. Use it when the choice changes their goal, or a step is outward or cannot be undone (merge, publish, send, delete, pay), needs a login or secret, or goes beyond what they allowed. It is the one way to interrupt the user about a decision; do not also ask it in a message. Keep working on the recommended option while you wait unless that step cannot be undone. Their choice comes back later as their own message ("Chose ... on ..."). Question at most ${MAX_QUESTION_CHARS} characters, labels at most ${MAX_LABEL_CHARS}, each consequence one sentence of at most ${MAX_CONSEQUENCE_CHARS}.`,
        parameters: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The question, verb first, in the user\'s words, about twelve words.' },
            options: {
              type: 'array',
              minItems: 2,
              maxItems: 4,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: 'The option\'s name.' },
                  consequence: { type: 'string', description: 'What happens if the user picks it, in one sentence.' },
                },
                required: ['label', 'consequence'],
              },
            },
            recommended: { type: 'integer', description: 'Index of the option you recommend, from 0.' },
            reason: { type: 'string', description: 'Why you recommend it, one sentence.' },
            thread_id: { type: 'string', description: 'The thread this question is about, when it is about one.' },
          },
          required: ['question', 'options', 'recommended'],
        },
      },
      async execute(input, options) {
        const value = fields(input)
        const agentId = options.agentId
        if (!agentId) throw new Error('ask_user requires a live Agent identity')
        const decision = await attention.ask({
          askedBy: agentId,
          question: String(value.question ?? ''),
          options: optionsOf(value.options),
          recommended: Number(value.recommended),
          ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
          ...(typeof value.thread_id === 'string' && value.thread_id ? { threadId: value.thread_id } : {}),
        })
        return `Decision card ${decision.id} is in front of the user. End this turn without repeating the question; their choice arrives as their message. If they answer in words instead, call close_decision with this id.`
      },
    })

    ctx.tools.register({
      schema: {
        name: 'close_decision',
        description: 'Close a decision card you asked with ask_user, once the user answered it in words (give the option you are going with) or it no longer matters (leave option out). A card the user already answered stays as it is.',
        parameters: {
          type: 'object',
          properties: {
            decision_id: { type: 'string', description: 'The id ask_user returned.' },
            option: { type: 'integer', description: 'Index of the option the user\'s words picked, from 0.' },
          },
          required: ['decision_id'],
        },
      },
      async execute(input, options) {
        const value = fields(input)
        const agentId = options.agentId
        if (!agentId) throw new Error('close_decision requires a live Agent identity')
        const choice = typeof value.option === 'number' ? value.option : undefined
        const decision = await attention.withdraw(String(value.decision_id ?? ''), agentId, choice)
        return decision.state === 'answered'
          ? `The user already answered this card: "${decision.options[decision.choice ?? 0]?.label ?? ''}".`
          : 'Decision card closed.'
      },
    })
  },
}

export default toolAttention
