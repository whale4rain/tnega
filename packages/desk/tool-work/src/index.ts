import type { Context } from '@tnega/core'
import type { DeskService, ReportKind } from '@tnega/desk'
import { ToolInputError, record, type ToolApproval } from '@tnega/tools'

/**
 * A Work thread's Desk tools (docs/plans/super-agent-backend.md §7):
 * `work_ack` posts a short acknowledgement where the request came from;
 * `work_report` says where the Work stands, can post a reply, and names the
 * pull request the Work opened; `topic_follow` and `topic_unrelated` change
 * what the Work hears; `signal_hand_back` gives a message beyond the
 * Mandate to the Desk's Gate. Replies go through the Desk's ordered outbox,
 * never straight to the platform.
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

function flag(input: Record<string, unknown>, name: string): boolean {
  const value = input[name]
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new ToolInputError(`${name} must be true or false`)
  return value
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
              pr: { type: 'string', description: 'The pull request this Work opened (its link). The Desk follows it: reviews, comments and failed checks reach you, and the Work ends when it is merged or closed.' },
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
          const pr = optionalText(value, 'pr')
          const view = await desk.report(deskId, caller(options.agentId), {
            kind: value.kind, text, ...(question ? { question } : {}), ...(reply ? { reply } : {}), ...(pr ? { pr } : {}),
          })
          return `Reported. The Work is ${view.stage}${reply ? '; the reply is queued and posted in order' : ''}${pr ? '; the Desk follows the pull request' : ''}.`
        },
      })
      tools.register({
        approval: deskOnly,
        schema: {
          name: 'topic_follow',
          description: 'Follow another conversation so its new messages reach this Work: a pull request (its link, owner/name#12 or #12) or an issue (its link; #12 always means a pull request). opened: this Work opened it, and the Work ends when it is merged or closed. context: only listen; a person writing there cannot restart the Work once it ends.',
          parameters: {
            type: 'object',
            properties: {
              topic: { type: 'string', minLength: 1, description: 'A link; or owner/name#12 or #12 for a pull request.' },
              opened: { type: 'boolean' },
              context: { type: 'boolean' },
            },
            required: ['topic'],
            additionalProperties: false,
          },
        },
        async execute(input, options) {
          const value = record(input)
          const topic = optionalText(value, 'topic')
          if (!topic) throw new ToolInputError('topic must not be empty')
          const opened = flag(value, 'opened')
          const context = flag(value, 'context')
          if (opened && context) throw new ToolInputError('a conversation this Work opened is not only context')
          const follow = await desk.follow(deskId, caller(options.agentId), { ref: topic, opened, context })
          return `Following ${topic}${follow.own ? ' as this Work\'s own' : follow.context ? ' for context' : ''}.`
        },
      })
      tools.register({
        approval: deskOnly,
        schema: {
          name: 'topic_unrelated',
          description: 'Stop following a conversation that turned out not to be this Work\'s business. Not the one the Work was asked on.',
          parameters: { type: 'object', properties: { topic: { type: 'string', minLength: 1, description: 'The link or reference it was followed by.' } }, required: ['topic'], additionalProperties: false },
        },
        async execute(input, options) {
          const topic = optionalText(record(input), 'topic')
          if (!topic) throw new ToolInputError('topic must not be empty')
          await desk.unrelated(deskId, caller(options.agentId), topic)
          return `No longer following ${topic}.`
        },
      })
      tools.register({
        approval: deskOnly,
        schema: {
          name: 'signal_hand_back',
          description: 'Hand a message you received back to the Desk because it asks for something beyond this Work\'s mandate. The Desk\'s coordinator decides it as a new request. Each message can be handed back once.',
          parameters: {
            type: 'object',
            properties: {
              signal_id: { type: 'string', minLength: 1, description: 'The signal id shown with the message.' },
              reason: { type: 'string', minLength: 1, description: 'Why it is beyond the mandate, in a sentence.' },
            },
            required: ['signal_id', 'reason'],
            additionalProperties: false,
          },
        },
        async execute(input, options) {
          const value = record(input)
          const signalId = optionalText(value, 'signal_id')
          const reason = optionalText(value, 'reason')
          if (!signalId || !reason) throw new ToolInputError('signal_id and reason must not be empty')
          const disposition = await desk.handBack(deskId, caller(options.agentId), signalId, reason)
          if (disposition.kind === 'queued') return 'Handed back: the coordinator will decide it as a new request.'
          if (disposition.kind === 'fanned-out') return 'Handed back: another Work that follows the same conversation has it.'
          if (disposition.kind === 'filtered') return `Handed back; the Desk's Gate set it aside (${disposition.reason}), so nothing more happens.`
          return 'Handed back.'
        },
      })
    },
  }
}

export const name = '@tnega/tool-work'
