import type { Context } from '@tnega/core'
import { record, ToolInputError, type ToolDefinition } from '@tnega/tools'

export const DRAFT_REVIEW_TOOL_NAME = 'draft_review'
export const MAX_REVIEW_NOTES = 30

/** One note on a line of the pull request's new side. */
export interface DraftNote {
  path: string
  line: number
  body: string
}

/** What the clients render: the summary and notes, never posted by the tool. */
export interface DraftReview {
  url: string
  summary: string
  notes: DraftNote[]
}

const PULL_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/u

export function parseDraftReview(input: unknown): DraftReview {
  const args = record(input)
  const url = typeof args.url === 'string' ? args.url.trim().replace(/\/$/u, '') : ''
  if (!PULL_URL.test(url)) throw new ToolInputError('url must be a GitHub pull request link, like https://github.com/owner/repo/pull/12')
  const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
  if (!summary) throw new ToolInputError('summary must say in a sentence or two what you think of the change')
  const raw = args.notes ?? []
  if (!Array.isArray(raw)) throw new ToolInputError('notes must be a list')
  if (raw.length > MAX_REVIEW_NOTES) throw new ToolInputError(`notes may list at most ${MAX_REVIEW_NOTES} notes`)
  const notes = raw.map((each, index) => {
    const note = record(each, `notes[${index}]`)
    const path = typeof note.path === 'string' ? note.path.trim() : ''
    const line = note.line
    const body = typeof note.body === 'string' ? note.body.trim() : ''
    if (!path) throw new ToolInputError(`notes[${index}].path must be a file path from the pull request`)
    if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) throw new ToolInputError(`notes[${index}].line must be a line number on the new side of the diff`)
    if (!body) throw new ToolInputError(`notes[${index}].body must say what to change and why`)
    return { path, line, body }
  })
  return { url, summary, notes }
}

/**
 * Model-facing `draft_review`: hand the person draft notes for a pull request
 * they are reviewing. Nothing is posted: the call is the record, and the app's
 * review screen shows the notes beside the diff for the person to keep, edit or
 * drop before they submit the review as their own (docs/design/app.md, "GitHub").
 */
export function createDraftReviewTool(): ToolDefinition {
  return {
    schema: {
      name: DRAFT_REVIEW_TOOL_NAME,
      description: 'Give the user draft review notes for a GitHub pull request they asked you to review. The notes are NOT posted: they appear beside the diff in the app, where the user keeps, edits or drops each one and submits the review as their own. Read the diff first (for example `gh pr diff <n>`). Put each note on a line of the new side of the diff; say what to change and why, briefly. Call it once per review with every note; a later call replaces the earlier drafts.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The pull request link, https://github.com/<owner>/<repo>/pull/<n>.' },
          summary: { type: 'string', description: 'Your read of the change in one to three sentences: is it sound, the real risks, what the tests cover.' },
          notes: {
            type: 'array',
            maxItems: MAX_REVIEW_NOTES,
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'File path as the pull request shows it.' },
                line: { type: 'integer', minimum: 1, description: 'Line number on the new side of the diff.' },
                body: { type: 'string', description: 'The note, as the user would post it.' },
              },
              required: ['path', 'line', 'body'],
            },
          },
        },
        required: ['url', 'summary', 'notes'],
      },
    },
    metadata: { readOnly: true },
    isConcurrencySafe: () => true,
    async execute(input) {
      const review = parseDraftReview(input)
      return { drafted: review.notes.length, posted: false, note: 'The user sees these notes beside the diff and decides what to post.' }
    },
  }
}

export const toolPullReview = {
  name: 'tool-pull-review',
  inject: ['tools'],
  apply(ctx: Context): void {
    ctx.tools.register(createDraftReviewTool())
  },
}
