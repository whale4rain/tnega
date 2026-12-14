import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { LLMAdapter } from '@tnega/agent'
import { ProjectHost } from '@tnega/project-host'
import { ApprovalBroker } from '@tnega/approval-host'
import { projectSessionRoot, workspaceProjectStateRoot } from '@tnega/home'

const hosts: ProjectHost[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
})

async function fixture(adapter?: LLMAdapter) {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-project-controls-'))
  roots.push(workspace, workspaceProjectStateRoot(workspace))
  const signals: AbortSignal[] = []
  const llm: LLMAdapter = { async complete(messages, _tools, options) {
    if (messages.some(message => message.role === 'user' && message.content?.includes('Correct the direction'))) {
      return { finishReason: 'stop', content: 'Corrected direction.' }
    }
    const signal = options?.signal
    if (!signal) throw new Error('Run must be cancellable')
    signals.push(signal)
    await new Promise<void>((_resolve, reject) => {
      const abort = () => reject(new Error('Fixture interrupted'))
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    })
    throw new Error('Fixture should only finish by cancellation')
  } }
  const host = new ProjectHost({ workspace, llm: adapter ?? llm, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker() })
  hosts.push(host)
  const record = await host.create({ name: 'Control' })
  roots.push(projectSessionRoot(workspace, record.id))
  const project = await host.mount(record.id)
  return { host, record, project, signals, workspace }
}

it('refuses coordinator deliverables at execution time', async () => {
  const { record, project } = await fixture()
  const result = await project.tools.execute('publish_artifact', { title: 'Report', content: 'Work' }, { agentId: record.coordinatorId })
  expect(result.ok).toBe(false)
  expect(await project.blackboard.list('artifact')).toHaveLength(0)
})

it('shares the first mount across concurrent callers', async () => {
  const { host } = await fixture()
  const record = await host.create({ name: 'Concurrent' })
  const opened = await Promise.all([host.mount(record.id), host.mount(record.id)])
  try { expect(opened[0] === opened[1]).toBe(true) }
  finally { await Promise.all(opened.map(project => project.ctx.fiber.dispose())) }
})

it('releases Session listeners when a project subscription closes', async () => {
  const { host, record, project } = await fixture()
  const agent = await project.threads.activate(record.coordinatorId)
  const received: unknown[] = []
  const stop = await host.watch(record.id, { send: event => received.push(event) })
  await agent.session.append('assistant/chunk', { id: 'stream', content: 'before' })
  expect(received).toContainEqual({ type: 'chunk', agentId: agent.id, text: 'before' })
  stop()
  received.length = 0
  await agent.session.append('assistant/chunk', { id: 'stream', content: 'after' })
  expect(received).toHaveLength(0)
})

it('reconnects with facts and current running state missed while disconnected', async () => {
  const { host, record, project } = await fixture()
  const initial = await host.snapshot(record.id)
  const child = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Recovered thread' })
  await project.threads.setState(child.id, 'done')
  await project.blackboard.commit({ kind: 'memory', id: 'new-memory', data: { text: 'Recovered memory' }, author: 'user', expectedVersion: null })
  const received: unknown[] = []
  const close = await host.watch(record.id, { after: initial.cursor, send: event => received.push(event) })
  try {
    expect(received).toContainEqual(expect.objectContaining({ type: 'snapshot', snapshot: expect.objectContaining({
      threads: expect.arrayContaining([expect.objectContaining({ id: child.id, state: 'done' })]),
      memory: expect.arrayContaining([expect.objectContaining({ id: 'new-memory' })]),
      running: expect.objectContaining({ [child.id]: false }),
    }) }))
  } finally { close() }
})

it('persists project pause, prevents routine runs and resumes queued work explicitly', async () => {
  const { host, record, project, workspace } = await fixture()
  const routine = await project.routines.create({ title: 'Daily', prompt: 'Work', schedule: { kind: 'interval', minutes: 5 } }, 'user')
  await project.blackboard.commit({ kind: 'routine', id: routine.id, data: { ...routine.data, nextRunAt: 0 }, expectedVersion: routine.version, author: 'user' })
  await host.stop(record.id)
  expect((await host.snapshot(record.id)).project).toMatchObject({ paused: true })
  await project.routines.tick()
  expect(await project.threads.list()).toHaveLength(1)
  await expect(project.routines.run(routine.id)).rejects.toThrow(/paused/u)
  await host.dispose()
  let calls = 0
  const reopened = new ProjectHost({ workspace, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker(), llm: { async complete() { calls += 1; return { content: 'Resumed', finishReason: 'stop' } } } })
  hosts.push(reopened)
  const loaded = await reopened.mount(record.id)
  expect(loaded.record).toMatchObject({ paused: true })
  const message = await reopened.sendUserMessage(record.id, 'Queued while paused')
  await loaded.routines.tick()
  expect(calls).toBe(0)
  expect(await loaded.threads.list()).toHaveLength(1)
  await reopened.resume(record.id)
  await expect.poll(async () => (await loaded.box.timeline()).some(entry => entry.causationId === message.messageId && entry.kind === 'agent-reply')).toBe(true)
  await loaded.routines.tick()
  expect(await loaded.threads.list()).toHaveLength(2)
})

it.each(['coordinator', 'thread'])('publishes separate tool chat messages for a %s and restores them from Box', async target => {
  let calls = 0
  const llm: LLMAdapter = { async complete() {
    calls += 1
    if (calls <= 2) return {
      content: 'Internal execution narration.', finishReason: 'tool_calls',
      toolCalls: [{ id: `chat-${calls}`, name: 'send_project_message', arguments: { message: `Visible message ${calls}` } }],
    }
    return { content: 'Work is complete.', finishReason: 'stop' }
  } }
  const { host, record, project, workspace } = await fixture(llm)
  const id = target === 'coordinator' ? record.coordinatorId
    : (await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Investigate' })).id
  if (target === 'coordinator') await host.sendUserMessage(record.id, 'Start work')
  else await host.sendThreadMessage(record.id, id, 'Start work')
  await expect.poll(async () => (await project.box.timeline()).filter(message => message.sender.id === id && message.kind === 'agent-reply').length).toBe(3)
  const visible = (await project.box.timeline()).filter(message => message.sender.id === id && message.kind === 'agent-reply')
  expect(visible.map(message => message.text)).toEqual(['Visible message 1', 'Visible message 2', 'Work is complete.'])
  await host.dispose()
  const reopened = new ProjectHost({ workspace, llm, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker() })
  hosts.push(reopened)
  const snapshot = await reopened.snapshot(record.id)
  const messages = target === 'coordinator' ? snapshot.messages : snapshot.threadMessages
  expect(messages.filter(message => message.kind === 'agent-reply').map(message => message.text))
    .toEqual(['Visible message 1', 'Visible message 2', 'Work is complete.'])
  expect(messages.some(message => message.text.includes('Internal execution narration'))).toBe(false)
})

it('restores Agent exchanges including nested parent messages in the snapshot', async () => {
  const { host, record, project } = await fixture({ async complete() { return { content: 'Done.', finishReason: 'stop' } } })
  const child = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Research' })
  const nested = await project.threads.spawn({ parentId: child.id, goal: 'Verify' })
  const base = { placement: { kind: 'thread' as const, threadId: nested.id }, kind: 'progress' as const }
  const sent = await project.box.send({ ...base, sender: { kind: 'agent', id: child.id }, recipients: [{ kind: 'agent', id: nested.id }], text: 'Use revised scope.' })
  const reply = await project.box.send({ ...base, sender: { kind: 'agent', id: nested.id }, recipients: [{ kind: 'agent', id: child.id }], text: 'Verified the scope.' })
  const direct = await project.box.send({ ...base, sender: { kind: 'user', id: 'user' }, recipients: [{ kind: 'agent', id: nested.id }], text: 'Direct user note.' })
  const snapshot = await host.snapshot(record.id)
  expect(snapshot.agentMessages.map(message => message.messageId)).toEqual(expect.arrayContaining([sent.messageId, reply.messageId]))
  expect(snapshot.agentMessages.some(message => message.messageId === direct.messageId)).toBe(false)
})

it('keeps normal messages asynchronous and interrupts the coordinator for an explicit correction', async () => {
  const { host, record, project, signals } = await fixture()
  await host.sendUserMessage(record.id, 'Start working')
  await expect.poll(() => signals.length).toBe(1)
  await host.sendUserMessage(record.id, 'Additional detail')
  expect(signals[0]?.aborted).toBe(false)
  const correction = await host.sendUserMessage(record.id, 'Correct the direction', undefined, true)
  await expect.poll(() => signals[0]?.aborted).toBe(true)
  await expect.poll(async () => (await project.box.timeline()).some(message => message.kind === 'agent-reply' && message.text === 'Corrected direction.')).toBe(true)
  const events = await project.registry.get(record.coordinatorId)?.session.read()
  expect(events?.filter(event => event.type === 'user/message' && event.payload.name === `box:${correction.messageId}`)).toHaveLength(1)
  expect(events?.some(event => event.type === 'user/message' && event.payload.content === 'Additional detail')).toBe(true)
})

it('stops only the coordinator and can redirect a child Thread independently', async () => {
  const { host, record, project, signals } = await fixture()
  const child = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Independent work' })
  await host.sendUserMessage(record.id, 'Start working')
  await expect.poll(() => signals.length).toBe(1)
  await host.sendThreadMessage(record.id, child.id, 'Start child work')
  await expect.poll(() => signals.length).toBe(2)
  expect(await host.stopThread(record.id, record.coordinatorId)).toBe(true)
  expect(signals[0]?.aborted).toBe(true)
  expect(signals[1]?.aborted).toBe(false)
  const correction = await host.sendThreadMessage(record.id, child.id, 'Correct the direction', true)
  await expect.poll(() => signals[1]?.aborted).toBe(true)
  await expect.poll(async () => (await project.box.timeline()).some(message => message.kind === 'agent-reply' && message.sender.id === child.id && message.text === 'Corrected direction.')).toBe(true)
  const events = await project.registry.get(child.id)?.session.read()
  expect(events?.filter(event => event.type === 'user/message' && event.payload.name === `box:${correction.messageId}`)).toHaveLength(1)
})

it('lists projects with what needs the user (open decisions), without mounting idle ones', async () => {
  const { host, record, project, workspace } = await fixture({ async complete() { return { content: 'Done.', finishReason: 'stop' } } })
  const waiting = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Ask first' })
  const blocked = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Needs access' })
  const failed = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Out of reach' })
  await project.threads.setState(waiting.id, 'waiting')
  await project.threads.setState(blocked.id, 'blocked')
  await project.threads.setState(failed.id, 'failed')
  // A thread waiting on the coordinator is not the user's turn; an open decision card is.
  const options = [{ label: 'Yes', consequence: 'It goes ahead.' }, { label: 'No', consequence: 'Nothing changes.' }]
  await project.ctx.attention.ask({ askedBy: record.coordinatorId, question: 'Grant access?', options, recommended: 1 })
  const closed = await project.ctx.attention.ask({ askedBy: record.coordinatorId, question: 'Retry?', options, recommended: 0 })
  await project.ctx.attention.answer(closed.id, 0)
  const [mounted] = await host.listWithStatus()
  expect(mounted).toMatchObject({ id: record.id, threads: { waiting: 1, failed: 1, working: 0 } })
  await host.dispose()
  // A fresh host reads the stored records without starting the project's Agents.
  const reopened = new ProjectHost({ workspace, llm: { async complete() { throw new Error('must not run') } }, builtinTools: false, permission: 'read-only', approvals: new ApprovalBroker() })
  hosts.push(reopened)
  const [idle] = await reopened.listWithStatus()
  expect(idle).toMatchObject({ id: record.id, threads: { waiting: 1, failed: 1, working: 0 } })
})
