import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { LLMAdapter } from '@tnega/agent'
import { ApprovalBroker } from '@tnega/approval-host'
import { workspaceProjectStateRoot } from '@tnega/home'
import { COORDINATOR_SYSTEM_PROMPT, THREAD_SYSTEM_PROMPT } from '@tnega/thread-local'
import { extensionMaxChildren, ProjectHost, withExtensionInstructions, type ProjectExtension } from '../src/index.js'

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

it('keeps the tools an extension hides from its own projects\' agents', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-hidden-tools-'))
  cleanups.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  cleanups.push(() => rm(workspaceProjectStateRoot(workspace), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const offered: string[][] = []
  const llm: LLMAdapter = {
    complete: async (_messages, tools) => {
      offered.push(tools.map(tool => tool.schema.name))
      return { finishReason: 'stop', content: 'ok' }
    },
  }
  const hider: ProjectExtension = {
    name: 'hider',
    hiddenTools: (record, thread) => record.kind !== 'desk' ? undefined : thread.parentId === undefined ? ['spawn_thread'] : thread.goal.startsWith('[work]') ? ['ask_user', 'spawn_thread'] : undefined,
    apply: () => undefined,
  }
  const projects = new ProjectHost({
    workspace, llm, systemConfig: { projectMemory: { enabled: false } }, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker(), extensions: [hider],
  })
  cleanups.push(() => projects.dispose())
  const toolsOf = async (kind: string | undefined, goal: string): Promise<string[]> => {
    offered.length = 0
    const record = await projects.create({ name: `${kind ?? 'Plain'} ${goal}`, ...(kind ? { kind } : {}) })
    const project = await projects.mount(record.id)
    const child = await project.threads.spawn({ parentId: record.coordinatorId, goal })
    const thread = await project.threads.activate(child.id)
    await thread.followup({ text: 'Go' })
    await thread.whenIdle()
    return offered.at(-1) ?? []
  }
  const hidden = await toolsOf('desk', '[work] Fix it')
  expect(hidden).not.toContain('ask_user')
  expect(hidden).not.toContain('spawn_thread')
  expect(hidden).toContain('send_project_message')
  expect(await toolsOf('desk', 'Research it')).toContain('ask_user')
  expect(await toolsOf(undefined, '[work] Fix it')).toContain('ask_user')

  // The coordinator of a project the extension owns loses only what it hides.
  for (const [kind, spawns] of [['desk', false], [undefined, true]] as const) {
    offered.length = 0
    const record = await projects.create({ name: `${kind ?? 'Plain'} coordinator`, ...(kind ? { kind } : {}) })
    const project = await projects.mount(record.id)
    const coordinator = await project.threads.activate(record.coordinatorId)
    await coordinator.followup({ text: 'Hello' })
    await coordinator.whenIdle()
    expect(offered.at(-1)?.includes('spawn_thread'), `${kind} coordinator`).toBe(spawns)
    expect(offered.at(-1)).toContain('send_project_message')
  }
})

it('starts a thread\'s tools in the folder an extension gives it, only inside the workspace', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-thread-folder-'))
  cleanups.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  cleanups.push(() => rm(workspaceProjectStateRoot(workspace), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  await mkdir(join(workspace, 'works', 'w1'), { recursive: true })
  await writeFile(join(workspace, 'works', 'w1', 'inside-checkout.txt'), 'x')
  await writeFile(join(workspace, 'at-the-top.txt'), 'x')
  // A link inside the workspace that points out of it is not a folder inside it.
  const elsewhere = await mkdtemp(join(tmpdir(), 'tnega-elsewhere-'))
  cleanups.push(() => rm(elsewhere, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  await writeFile(join(elsewhere, 'outside-the-workspace.txt'), 'x')
  await symlink(elsewhere, join(workspace, 'works', 'linked'), 'junction')
  const listed: string[] = []
  const llm: LLMAdapter = {
    complete: async messages => {
      const last = messages.at(-1)
      if (last?.role === 'tool') {
        listed.push(typeof last.content === 'string' ? last.content : JSON.stringify(last.content))
        return { finishReason: 'stop', content: 'ok' }
      }
      return { finishReason: 'tool_calls', toolCalls: [{ id: `call-${listed.length}`, name: 'list_dir', arguments: { path: '.' } }] }
    },
  }
  const folders: ProjectExtension = {
    name: 'folders',
    threadFolder: (record, thread) => record.kind !== 'desk' ? undefined : thread.goal === 'inside' ? 'works/w1' : thread.goal === 'outside' ? '..' : thread.goal === 'linked' ? 'works/linked' : undefined,
    apply: () => undefined,
  }
  const projects = new ProjectHost({
    workspace, llm, systemConfig: { projectMemory: { enabled: false } }, builtinTools: {}, permission: 'read-only', approvals: new ApprovalBroker(), extensions: [folders],
  })
  cleanups.push(() => projects.dispose())
  const record = await projects.create({ name: 'Desk', kind: 'desk' })
  const project = await projects.mount(record.id)
  for (const goal of ['inside', 'outside', 'linked']) {
    const child = await project.threads.spawn({ parentId: record.coordinatorId, goal })
    const thread = await project.threads.activate(child.id)
    await thread.followup({ text: 'Go' })
    await thread.whenIdle()
  }
  expect(listed[0]).toContain('inside-checkout.txt')
  expect(listed[0]).not.toContain('at-the-top.txt')
  // A folder outside the workspace is ignored: the thread stays in the workspace.
  expect(listed[1]).toContain('at-the-top.txt')
  expect(listed[2]).toContain('at-the-top.txt')
  expect(listed[2]).not.toContain('outside-the-workspace.txt')
})

it('lets an extension that keeps its own count raise the thread limit of its projects', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-max-children-'))
  cleanups.push(() => rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  cleanups.push(() => rm(workspaceProjectStateRoot(workspace), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  // Answers only at the end, so every started thread stays working meanwhile.
  let release: () => void = () => undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const llm: LLMAdapter = { complete: async () => { await gate; return { finishReason: 'stop', content: 'ok' } } }
  const slots: ProjectExtension = { name: 'slots', maxChildren: record => record.kind === 'desk' ? 5 : undefined, apply: () => undefined }
  const projects = new ProjectHost({
    workspace, llm, systemConfig: { projectMemory: { enabled: false } }, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker(), extensions: [slots],
  })
  cleanups.push(() => projects.dispose())
  const spawned = async (kind: string | undefined): Promise<number> => {
    const record = await projects.create({ name: kind ?? 'Plain', ...(kind ? { kind } : {}) })
    const project = await projects.mount(record.id)
    let count = 0
    for (let n = 0; n < 6; n += 1) {
      try {
        const child = await project.threads.spawn({ parentId: record.coordinatorId, goal: `Thing ${n}` })
        // Started, so it counts as working until its turn ends (never, here).
        void (await project.threads.activate(child.id)).followup({ text: 'Go' })
        await new Promise(resolve => setTimeout(resolve, 20))
        count += 1
      } catch {
        break
      }
    }
    return count
  }
  expect(await spawned('desk')).toBe(5)
  expect(await spawned(undefined)).toBe(3)
  release()
})

it('takes the largest thread limit, and keeps the host\'s when no extension says', () => {
  const record = { id: 'p', name: 'Desk', kind: 'desk', coordinatorId: 'c', createdAt: 0, updatedAt: 0 }
  const asks = (value: number | undefined): ProjectExtension => ({ name: `asks-${value}`, maxChildren: () => value, apply: () => undefined })
  expect(extensionMaxChildren(undefined, [], record)).toBeUndefined()
  expect(extensionMaxChildren(4, [asks(undefined)], record)).toBe(4)
  expect(extensionMaxChildren(undefined, [asks(8), asks(2)], record)).toBe(8)
  expect(extensionMaxChildren(10, [asks(8)], record)).toBe(10)
  expect(extensionMaxChildren(undefined, [asks(0), asks(2.5)], record)).toBeUndefined()
})
