import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { LLMAdapter } from '@tnega/agent'
import { ApprovalBroker } from '@tnega/approval-host'
import { workspaceProjectStateRoot } from '@tnega/home'
import { COORDINATOR_SYSTEM_PROMPT, THREAD_SYSTEM_PROMPT } from '@tnega/thread-local'
import { ProjectHost, withExtensionInstructions, type ProjectExtension } from '../src/index.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Remembers each system prompt it was given, and ends every turn at once. */
function remembering(): { llm: LLMAdapter; systems: string[] } {
  const systems: string[] = []
  const llm: LLMAdapter = {
    complete: async messages => {
      const system = messages.find(message => message.role === 'system')
      if (typeof system?.content === 'string') systems.push(system.content)
      return { finishReason: 'stop', content: 'ok' }
    },
  }
  return { llm, systems }
}

const desk: ProjectExtension = {
  name: 'desk-words',
  instructions: record => record.kind === 'desk' ? { coordinator: 'You run the Desk.', thread: 'You run one Desk Work.' } : undefined,
  apply: () => undefined,
}

it('adds an extension\'s words after the host\'s prompts, only in the projects it owns', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-instructions-'))
  cleanups.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  cleanups.push(() => rm(workspaceProjectStateRoot(workspace), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const { llm, systems } = remembering()
  const projects = new ProjectHost({
    workspace, llm, systemConfig: { projectMemory: { enabled: false } }, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker(), extensions: [desk],
  })
  cleanups.push(() => projects.dispose())

  for (const [kind, coordinatorWords, threadWords] of [['desk', true, true], [undefined, false, false]] as const) {
    systems.length = 0
    const record = await projects.create({ name: kind ?? 'Plain', ...(kind ? { kind } : {}) })
    const project = await projects.mount(record.id)
    const coordinator = await project.threads.activate(record.coordinatorId)
    await coordinator.followup({ text: 'Hello' })
    await coordinator.whenIdle()
    const child = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Do a thing' })
    const thread = await project.threads.activate(child.id)
    await thread.followup({ text: 'Go' })
    await thread.whenIdle()
    expect(systems.some(system => system.includes('You run the Desk.')), `${kind} coordinator`).toBe(coordinatorWords)
    expect(systems.some(system => system.includes('You run one Desk Work.')), `${kind} thread`).toBe(threadWords)
    // A coordinator is never given a thread's words, nor a thread the coordinator's.
    expect(systems.some(system => system.includes('You run the Desk.') && system.includes('You run one Desk Work.'))).toBe(false)
  }
})

it('keeps the host prompt first and each extension\'s words as their own paragraph', () => {
  const record = { id: 'p', name: 'Desk', kind: 'desk', coordinatorId: 'c', createdAt: 0, updatedAt: 0 }
  const blank: ProjectExtension = { name: 'blank', instructions: () => ({ coordinator: '  ' }), apply: () => undefined }
  expect(withExtensionInstructions(COORDINATOR_SYSTEM_PROMPT, [desk, blank], record, 'coordinator')).toBe(`${COORDINATOR_SYSTEM_PROMPT}\n\nYou run the Desk.`)
  expect(withExtensionInstructions(THREAD_SYSTEM_PROMPT, [], record, 'thread')).toBe(THREAD_SYSTEM_PROMPT)
})
