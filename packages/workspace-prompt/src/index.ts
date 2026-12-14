import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@tnega/core'
import type { AgentPreStepEvent } from '@tnega/agent'
import type { ModelMessage } from '@tnega/session'
import { workspaceStateDir } from '@tnega/home'

export async function readWorkspacePrompt(workspace: string): Promise<string> {
  try { return await readFile(join(workspaceStateDir(workspace), 'user-prompt.txt'), 'utf8') }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  }
}

export async function writeWorkspacePrompt(workspace: string, prompt: string): Promise<void> {
  if (prompt.length > 32000) throw new RangeError('Workspace prompt must be at most 32000 characters')
  const directory = workspaceStateDir(workspace)
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `user-prompt-${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, prompt.trim(), 'utf8')
    await rename(temporary, join(directory, 'user-prompt.txt'))
  } finally { await rm(temporary, { force: true }) }
}

const BLOCK = /<workspace-user-instructions>\n([^\n]*)\n<\/workspace-user-instructions>/g

function block(prompt: string): string {
  return `<workspace-user-instructions>\n${JSON.stringify(prompt)}\n</workspace-user-instructions>`
}

/**
 * The instructions the model was last given: the newest block in its system
 * messages (the frame, or a later change notice), or none.
 */
function instructionsIn(messages: readonly ModelMessage[]): string {
  let latest = ''
  for (const message of messages) {
    if (message.role !== 'system') continue
    for (const match of message.content.matchAll(BLOCK)) {
      try {
        const value: unknown = JSON.parse(match[1]!)
        if (typeof value === 'string') latest = value
      } catch { /* not ours */ }
    }
  }
  return latest
}

export const workspacePrompt = {
  name: 'workspace-prompt',
  inject: ['systemPrompt'],
  apply(ctx: Context, { workspace }: { workspace: string }) {
    const prompts = ctx.systemPrompt
    const wrap = (prompt: string) => prompt ? block(prompt) : ''
    // Part of the prompt frame, which is rebuilt only at compaction (or for a
    // new session). An edit in between is announced once, at the start of the
    // next run, as a trailing system message: the cached prefix stays intact.
    ctx.effect(() => prompts.registerContext({
      name: 'workspace:user-instructions', order: 100,
      content: async () => wrap(await readWorkspacePrompt(workspace)),
    }))
    ctx.on('agent/pre-step', async (event: AgentPreStepEvent, next: () => unknown) => {
      if (event.index !== 0) return next()
      const current = await readWorkspacePrompt(workspace)
      if (current !== instructionsIn(event.messages)) {
        event.messages.push({ role: 'system', name: 'workspace-instructions', content: current
          ? `The user changed the workspace instructions. These replace any earlier workspace instructions:\n${block(current)}`
          : `The user cleared the workspace instructions. Ignore the earlier ones:\n${block('')}` })
      }
      return next()
    })
  },
}

export const name = '@tnega/workspace-prompt'

export * from './routes.js'
