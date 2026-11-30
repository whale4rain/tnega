import type { Context } from '@tnega/core'
import type { DeskService, ReportKind } from '@tnega/desk'
import { ToolInputError, record, type ToolApproval } from '@tnega/tools'

/**
 * A Work thread's Desk tools (docs/plans/super-agent-backend.md §6):
 * `work_ack` posts a short acknowledgement where the request came from;
 * `work_report` says where the Work stands, and can post a reply. Replies go
 * through the Desk's ordered outbox, never straight to the platform.
 *
 * A project extension, like `@tnega/tool-desk-route`: threads of a Desk see
 * these tools; a thread that runs no Work gets an error from them.
 */

export interface DeskProjectTarget {
  record: { id: string; kind?: string }
}

const REPORT_KINDS: readonly ReportKind[] = ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped']

function isReportKind(value: unknown): value is ReportKind {
  return REPORT_KINDS.some(kind => kind === value)
}

function caller(agentId: string | undefined): string {
  if (!agentId) throw new Error('Work tools need a live thread identity')
  return agentId
}

function optionalText(input: Record<string, unknown>, name: string): string | undefined {
  const value = input[name]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ToolInputError(`${name} must be a string`)
  return value.trim() || undefined
}

/**
 * These tools change only Desk records; what leaves the Desk (a reply on
 * GitHub) is bounded by the Desk's Policy and the Work's Mandate, not by a
 * per-call approval. In a read-only project the host still asks.
 */
const deskOnly = (): ToolApproval => ({ need: 'none' })

/** The extension; the Desk is looked up when a project mounts. */
export function workTools(deskOf: () => DeskService) {
  return {
    name: 'desk-work-tools',
    apply(ctx: Context, project: DeskProjectTarget): void {
      if (project.record.kind !== 'desk') return
      const deskId = project.record.id
      const desk = deskOf()
      const tools = ctx.get('tools')
      tools.register({
        approval: deskOnly,
        schema: {
          name: 'work_ack',
          description: 'Post a short acknowledgement where your Work\'s request came from (for example a GitHub comment), such as what you will do. Only for a thread that runs a Desk Work.',
          parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
        },
        async execute(input, options) {
          const text = optionalText(record(input), 'text')
          if (!text) throw new ToolInputError('text must not be empty')
          const message = await desk.ack(deskId, caller(options.agentId), text)
          return `Queued the acknowledgement (${message.id}); it is posted in order.`
        },
      })
      tools.register({
        approval: deskOnly,
        schema: {
          name: 'work_report',
          description: 'Say where your Desk Work stands. ready: done (a reply is posted as the result); waiting: you need an answer (put it in question); progress, blocked, failed: as named; dropped: the Work cannot or should not be done and ends. reply posts a message where the request came from; leave it out to post nothing.',
          parameters: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: [...REPORT_KINDS] },
              text: { type: 'string', minLength: 1, description: 'For the Desk: what happened, in a sentence or two.' },
              question: { type: 'string', description: 'waiting: the question that needs an answer.' },
              reply: { type: 'string', description: 'A message for the person who asked, posted where they asked.' },
            },
            required: ['kind', 'text'],
            additionalProperties: false,
          },
        },
        async execute(input, options) {
          const value = record(input)
          if (!isReportKind(value.kind)) throw new ToolInputError(`kind must be one of ${REPORT_KINDS.join(', ')}`)
          const text = optionalText(value, 'text')
          if (!text) throw new ToolInputError('text must not be empty')
          const question = optionalText(value, 'question')
          const reply = optionalText(value, 'reply')
          const view = await desk.report(deskId, caller(options.agentId), {
            kind: value.kind, text, ...(question ? { question } : {}), ...(reply ? { reply } : {}),
          })
          return `Reported. The Work is ${view.stage}${reply ? '; the reply is queued and posted in order' : ''}.`
        },
      })
    },
  }
}

export const name = '@tnega/tool-work'
