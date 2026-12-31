import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { agents, type LLMAdapter } from '@tnega/agent'
import { USER_ADDRESS, agentAddress, type BoxEnvelope } from '@tnega/box'
import { Context } from '@tnega/core'
import { SessionLog } from '@tnega/session'
import { tools } from '../../../tools/src/index.js'
import { blackboardLocal } from '../../../project/blackboard-local/src/index.js'
import { boxBlackboard } from '../../../project/box-blackboard/src/index.js'
import { threadLocal } from '../../../project/thread-local/src/index.js'
import { toolThread } from '../../../project/tool-thread/src/index.js'
import { ALL_DONE_NOTE, REPORT_REMINDER, projectLoop, type ProjectLoopConfig } from '../src/index.js'

const directories: string[] = []
afterEach(async () => {
  // Windows 上文件可能还被后台写入占着，重试比让清理失败更诚实。
  await Promise.all(directories.splice(0).map(path => rm(path, {
    recursive: true, force: true, maxRetries: 10, retryDelay: 50,
  })))
})

const llm = { complete: async () => ({ finishReason: 'stop' as const, content: 'understood' }) }
const project = {
  id: '22222222-2222-4222-8222-222222222222',
  name: 'Notes',
  coordinatorId: '11111111-1111-4111-8111-111111111111',
  goal: 'Track findings',
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'tnega-loop-'))
  directories.push(root)
  return root
}

async function mount(root: string, options: { loop?: boolean; llm?: LLMAdapter; batch?: ProjectLoopConfig['batch']; quietReports?: ProjectLoopConfig['quietReports'] } = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(blackboardLocal, { root: join(root, 'blackboard') })
  await ctx.plugin(boxBlackboard, { projectId: project.id })
  await ctx.plugin(agents)
  await ctx.plugin(threadLocal, { projectId: project.id, root, llm: options.llm ?? llm, permission: 'read-only' })
  if (options.loop !== false) {
    await ctx.plugin(projectLoop, {
      projectId: project.id,
      sweepIntervalMs: 0,
      ...(options.batch !== undefined ? { batch: options.batch } : {}),
      ...(options.quietReports ? { quietReports: options.quietReports } : {}),
    })
  }
  return ctx
}

async function waitFor<T>(probe: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

function timeline(ctx: Context): Promise<BoxEnvelope[]> {
  return ctx.box.timeline()
}

/** Wait until the coordinator ran a turn that read this Box message. */
async function coordinatorRead(ctx: Context, coordinatorId: string, messageId: string): Promise<void> {
  const agent = await ctx.threads.activate(coordinatorId)
  await waitFor(async () => {
    const events = await agent.session.read()
    const read = events.findIndex(event => event.type === 'user/message' && event.payload.name === `box:${messageId}`)
    return read >= 0 && events.slice(read).some(event => event.type === 'turn/end') ? true : undefined
  }, 'the coordinator to read the report')
}

/** Coordinator messages in the main room. */
async function roomReplies(ctx: Context, coordinatorId: string): Promise<BoxEnvelope[]> {
  return (await timeline(ctx)).filter(entry => entry.kind === 'agent-reply' && entry.sender.id === coordinatorId)
}

it('reports a failed child Run once and never reuses its earlier successful answer', async () => {
  const root = await workspace()
  const failing: LLMAdapter = { async complete(messages) {
    if (messages.some(message => message.content === 'Fail this run')) throw new Error('Provider unavailable')
    return { finishReason: 'stop', content: 'Earlier success' }
  } }
  const ctx = await mount(root, { llm: failing })
  let childId: string
  try {
    const parent = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: parent.id, goal: 'Check service' })
    childId = child.id
    const agent = await ctx.threads.activate(child.id)
    await agent.followup({ text: 'Succeed first' })
    await waitFor(async () => (await timeline(ctx)).find(entry => entry.kind === 'complete'), 'first completion')
    await waitFor(async () => (await ctx.threads.get(child.id))?.state === 'done' ? true : undefined, 'first settled state')
    await agent.followup({ text: 'Fail this run' })
    await waitFor(async () => agent.status === 'idle' ? true : undefined, 'failed Run to stop')
    await expect.poll(async () => (await ctx.threads.get(child.id))?.state).toBe('failed')
    const failure = await waitFor(async () => (await timeline(ctx)).find(entry => entry.kind === 'failed'), 'failure report')
    expect(failure).toMatchObject({ sender: agentAddress(child.id), recipients: [agentAddress(parent.id)] })
    expect(failure.text).toContain('Provider unavailable')
    await coordinatorRead(ctx, parent.id, failure.messageId)
    expect((await timeline(ctx)).filter(entry => entry.kind === 'complete')).toHaveLength(1)
  } finally {
    await ctx.fiber.dispose()
  }
  const recovered = await mount(root)
  try {
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await recovered.threads.get(childId))?.state).toBe('failed')
    expect((await timeline(recovered)).filter(entry => entry.kind === 'failed')).toHaveLength(1)
  } finally {
    await recovered.fiber.dispose()
  }
})

it('recovers a durable failure that happened before the Loop attached', async () => {
  const root = await workspace()
  const ctx = await mount(root, { loop: false, llm: { async complete() { throw new Error('Offline') } } })
  try {
    const parent = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: parent.id, goal: 'Check service' })
    const agent = await ctx.threads.activate(child.id)
    await agent.followup({ text: 'Check' })
    await waitFor(async () => (await agent.session.read()).find(event => event.type === 'turn/end'), 'durable end')
    await ctx.plugin(projectLoop, { projectId: project.id, sweepIntervalMs: 0 })
    await expect.poll(async () => (await ctx.threads.get(child.id))?.state).toBe('failed')
    const failure = await waitFor(async () => (await timeline(ctx)).find(entry => entry.kind === 'failed'), 'recovered failure')
    expect(failure.text).toContain('Offline')
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each(['resolved', 'idle'] as const)('recovers a missing failure report without overwriting a later %s decision', async state => {
  const root = await workspace()
  const ctx = await mount(root, { loop: false, llm: { async complete() { throw new Error('Offline') } } })
  try {
    const parent = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: parent.id, goal: 'Check service' })
    const agent = await ctx.threads.activate(child.id)
    await agent.followup({ text: 'Check' })
    await waitFor(async () => (await agent.session.read()).find(event => event.type === 'turn/end'), 'durable end')
    await agent.whenIdle()
    await ctx.threads.setState(child.id, state)
    await ctx.plugin(projectLoop, { projectId: project.id, sweepIntervalMs: 0 })
    const failure = await waitFor(async () => (await timeline(ctx)).find(entry => entry.kind === 'failed'), 'recovered failure')
    await waitFor(async () => (await ctx.box.delivery(failure.messageId, agentAddress(parent.id)))?.status === 'acked' ? true : undefined, 'failure delivery')
    expect((await ctx.threads.get(child.id))?.state).toBe(state)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reports an intermediate failed Run while preserving a queued successful Run', async () => {
  const root = await workspace()
  let rejectFirst: ((error: Error) => void) | undefined
  let started = false
  const ctx = await mount(root, { llm: { async complete(messages) {
    if (!started && messages.some(message => message.content === 'First run')) {
      started = true
      await new Promise<void>((_resolve, reject) => { rejectFirst = reject })
    }
    return { finishReason: 'stop', content: 'Recovered successfully' }
  } } })
  try {
    const parent = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: parent.id, goal: 'Check service' })
    const agent = await ctx.threads.activate(child.id)
    await agent.followup({ text: 'First run' })
    await waitFor(async () => rejectFirst ? true : undefined, 'first request')
    await agent.followup({ text: 'Retry with new direction' })
    rejectFirst?.(new Error('Transient failure'))
    await waitFor(async () => (await timeline(ctx)).find(entry => entry.kind === 'complete'), 'successful second Run')
    await expect.poll(async () => (await ctx.threads.get(child.id))?.state).toBe('done')
    const reports = (await timeline(ctx)).filter(entry => entry.sender.id === child.id && ['failed', 'complete'].includes(entry.kind))
    expect(reports.map(entry => entry.kind)).toEqual(['failed', 'complete'])
    expect(reports[1]?.text).toBe('Recovered successfully')
  } finally {
    rejectFirst?.(new Error('Test cleanup'))
    await ctx.fiber.dispose()
  }
})

it('does not report user cancellation as a failure or repeat an older completion', async () => {
  const root = await workspace()
  let entered = false
  const ctx = await mount(root, { llm: { async complete(messages, _tools, options) {
    if (messages.some(message => message.content === 'Wait for cancellation')) {
      entered = true
      await new Promise<void>((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    }
    return { finishReason: 'stop', content: 'Earlier success' }
  } } })
  try {
    const parent = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: parent.id, goal: 'Check service' })
    const agent = await ctx.threads.activate(child.id)
    await agent.followup({ text: 'Succeed first' })
    await waitFor(async () => (await ctx.threads.get(child.id))?.state === 'done' ? true : undefined, 'first completion')
    await agent.followup({ text: 'Wait for cancellation' })
    await waitFor(async () => entered ? true : undefined, 'blocked model')
    agent.cancel({ type: 'user' })
    await expect.poll(async () => (await ctx.threads.get(child.id))?.state).toBe('idle')
    expect((await timeline(ctx)).filter(entry => entry.kind === 'failed')).toHaveLength(0)
    expect((await timeline(ctx)).filter(entry => entry.kind === 'complete')).toHaveLength(1)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('delivers a user message into the coordinator Session and publishes its reply', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    await ctx.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'main' },
      kind: 'user-message',
      text: 'What did we decide about the release?',
    })

    const reply = await waitFor(
      async () => (await timeline(ctx)).find(entry => entry.kind === 'agent-reply'),
      'the coordinator reply',
    )
    expect(reply).toMatchObject({
      sender: { kind: 'agent', id: coordinator.id },
      placement: { kind: 'main' },
      text: 'understood',
    })
    // 回复挂在触发它的用户消息上：主对话按因果关系就能还原成一条时间线。
    const userMessage = (await timeline(ctx)).find(entry => entry.kind === 'user-message')!
    expect(reply.causationId).toBe(userMessage.messageId)
    // 发布回复与确认投递是两条路径（前者看 Session，后者看 Box），分别等它们落定。
    await waitFor(
      async () => (await ctx.box.delivery(userMessage.messageId, agentAddress(coordinator.id)))
        ?.status === 'acked' ? true : undefined,
      'the delivery to be acked',
    )

    const session = await ctx.threads.activate(coordinator.id)
    const events = await session.session.read()
    const admitted = events.filter(event => event.type === 'user/message')
    expect(admitted).toHaveLength(1)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('accepts two user messages while the coordinator has not replied yet', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    for (const text of ['first thing', 'and also this']) {
      await ctx.box.send({
        sender: USER_ADDRESS,
        recipients: [agentAddress(coordinator.id)],
        placement: { kind: 'main' },
        kind: 'user-message',
        text,
      })
    }
    await waitFor(
      async () => (await timeline(ctx)).find(entry => entry.kind === 'agent-reply'),
      'the coordinator reply',
    )
    const agent = await ctx.threads.activate(coordinator.id)
    // 两条都在协调者的模型可见历史里，一条都没丢。它们可能落在同一轮（第二条以 steer
    // 进入），也可能各起一轮 —— 顺序不变，缺席才是问题。
    await waitFor(
      async () => {
        const texts = (await agent.session.read())
          .filter(event => event.type === 'user/message')
          .map(event => event.payload.content)
        return texts.length === 2 ? texts : undefined
      },
      'both user messages to be admitted',
    ).then(texts => expect(texts).toEqual(['first thing', 'and also this']))
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps a finished thread result in its thread and out of the main conversation, waking the coordinator once all work is done', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Summarise section 2' })
    await ctx.box.send({
      sender: agentAddress(coordinator.id),
      recipients: [agentAddress(child.id)],
      // 派工在时间线上的位置就是卡片的位置：它出现在协调者这轮发言之后。
      placement: { kind: 'main' },
      kind: 'dispatch',
      text: 'Summarise section 2 and report back.',
      threadId: child.id,
    })

    const report = await waitFor(
      async () => (await timeline(ctx))
        .find(entry => entry.kind === 'complete' && entry.sender.id === child.id),
      'the child report',
    )
    expect(report.recipients).toEqual([agentAddress(coordinator.id)])
    await waitFor(
      async () => (await ctx.threads.get(child.id))?.state === 'done' ? true : undefined,
      'the child thread to settle',
    )

    // 结果留在完成它的 Thread 里：回报在 Thread 自己的位置上；最终回答不作为聊天消息发布，
    // 用户读的是 Thread 用 send_project_message 主动发出的那条。
    expect(report.placement).toEqual({ kind: 'thread', threadId: child.id })
    expect((await timeline(ctx)).some(entry => entry.kind === 'agent-reply' && entry.sender.id === child.id)).toBe(false)
    // The brief reaches the thread with a reminder to report like a colleague; the Box copy stays as sent.
    const brief = (await (await ctx.threads.activate(child.id)).session.read()).find(event => event.type === 'user/message')
    expect(brief?.type === 'user/message' && typeof brief.payload.content === 'string' ? brief.payload.content : '')
      .toBe(`Summarise section 2 and report back.\n\n${REPORT_REMINDER}`)
    await waitFor(
      async () => (await ctx.box.delivery(report.messageId, agentAddress(coordinator.id)))?.status === 'acked'
        ? true
        : undefined,
      'the report to reach the coordinator',
    )

    // 它是最后一份在跑的工作：回报起一轮，并提醒协调者收尾；这一轮不说话就不进主对话。
    await coordinatorRead(ctx, coordinator.id, report.messageId)
    const parent = await ctx.threads.activate(coordinator.id)
    const read = (await parent.session.read()).find(event => event.type === 'user/message' && event.payload.name === `box:${report.messageId}`)
    expect(read?.type === 'user/message' && typeof read.payload.content === 'string' ? read.payload.content : '').toContain(ALL_DONE_NOTE)
    const main = (await timeline(ctx)).filter(entry => entry.placement.kind === 'main')
    expect(main.map(entry => entry.kind)).toEqual(['dispatch'])
    expect(main[0]).toMatchObject({ threadId: child.id })

    // 用户下一次在主对话里发言时，协调者已经知道这份结果。
    await ctx.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'main' },
      kind: 'user-message',
      text: 'How did section 2 go?',
    })
    await waitFor(
      async () => (await timeline(ctx)).some(entry => entry.placement.kind === 'main'
        && entry.kind === 'agent-reply' && entry.sender.id === coordinator.id) ? true : undefined,
      'the coordinator answer',
    )
    const events = await parent.session.read()
    const inputs = events.filter(event => event.type === 'user/message')
    expect(inputs.map(event => event.payload.name)).toContain(`box:${report.messageId}`)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps reports quiet while other threads still work, then wakes the coordinator on the last one', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const first = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Write part 1', label: 'Part 1' })
    const second = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Write part 2', label: 'Part 2' })
    await ctx.threads.setState(first.id, 'working')
    await ctx.threads.setState(second.id, 'working')
    const parent = await ctx.threads.activate(coordinator.id)
    const early = await ctx.box.send({
      sender: agentAddress(first.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: first.id },
      kind: 'complete',
      text: 'Part 1 is in part1.md.',
    })
    await waitFor(
      async () => (await ctx.box.delivery(early.messageId, agentAddress(coordinator.id)))?.status === 'acked' ? true : undefined,
      'the first report to reach the coordinator',
    )
    // Part 2 still works: the first report only joins the coordinator's context.
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await parent.session.read()).some(event => event.type === 'turn/start')).toBe(false)

    const last = await ctx.box.send({
      sender: agentAddress(second.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: second.id },
      kind: 'complete',
      text: 'Part 2 is in part2.md.',
    })
    await coordinatorRead(ctx, coordinator.id, last.messageId)
    const inputs = (await parent.session.read()).filter(event => event.type === 'user/message')
    const content = (id: string) => {
      const input = inputs.find(event => event.payload.name === `box:${id}`)
      return input?.type === 'user/message' && typeof input.payload.content === 'string' ? input.payload.content : ''
    }
    expect(content(early.messageId)).not.toContain(ALL_DONE_NOTE)
    expect(content(last.messageId)).toContain(ALL_DONE_NOTE)
    expect((await parent.session.read()).filter(event => event.type === 'turn/start')).toHaveLength(1)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('never wakes the coordinator for a thread it keeps quiet, and wakes on the last other one', async () => {
  const root = await workspace()
  const ctx = await mount(root, { quietReports: thread => thread.goal.startsWith('[quiet]') })
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const quiet = await ctx.threads.spawn({ parentId: coordinator.id, goal: '[quiet] Fix the date bug', label: 'Quiet' })
    const loud = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Write part 2', label: 'Part 2' })
    await ctx.threads.setState(quiet.id, 'working')
    await ctx.threads.setState(loud.id, 'working')
    const parent = await ctx.threads.activate(coordinator.id)
    const send = (thread: { id: string }, kind: 'complete' | 'failed', text: string) => ctx.box.send({
      sender: agentAddress(thread.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: thread.id },
      kind,
      text,
    })
    const acked = (id: string, what: string) => waitFor(
      async () => (await ctx.box.delivery(id, agentAddress(coordinator.id)))?.status === 'acked' ? true : undefined,
      what,
    )
    // The quiet thread still works, yet the other thread's report ends all the work the coordinator watches.
    const last = await send(loud, 'complete', 'Part 2 is in part2.md.')
    await coordinatorRead(ctx, coordinator.id, last.messageId)
    expect((await parent.session.read()).filter(event => event.type === 'turn/start')).toHaveLength(1)

    const failure = await send(quiet, 'failed', 'The clone failed.')
    await acked(failure.messageId, 'the quiet failure to reach the coordinator')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await parent.session.read()).filter(event => event.type === 'turn/start')).toHaveLength(1)

    const done = await send(quiet, 'complete', 'The fix is in PR 12.')
    await acked(done.messageId, 'the quiet report to reach the coordinator')
    await new Promise(resolve => setTimeout(resolve, 100))
    const inputs = (await parent.session.read()).filter(event => event.type === 'user/message')
    const content = inputs.find(event => event.payload.name === `box:${done.messageId}`)
    expect(content?.type === 'user/message' && typeof content.payload.content === 'string' ? content.payload.content : '').not.toContain(ALL_DONE_NOTE)
    expect((await parent.session.read()).filter(event => event.type === 'turn/start')).toHaveLength(1)

    // An approval the quiet thread waits on still needs the coordinator.
    const request = await ctx.box.send({
      sender: agentAddress(quiet.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: quiet.id },
      kind: 'request',
      text: 'May I run git push?',
    })
    await coordinatorRead(ctx, coordinator.id, request.messageId)
    expect((await parent.session.read()).filter(event => event.type === 'turn/start')).toHaveLength(2)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('keeps an unread thread\'s reports out of the coordinator\'s context, and sets its state', async () => {
  const root = await workspace()
  const ctx = await mount(root, { quietReports: thread => thread.goal.startsWith('[unread]') ? 'unread' : false })
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: '[unread] Fix it', label: 'Unread' })
    await ctx.threads.setState(child.id, 'working')
    const parent = await ctx.threads.activate(coordinator.id)
    const report = await ctx.box.send({
      sender: agentAddress(child.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: child.id },
      kind: 'complete',
      text: 'Fixed in PR 12.',
    })
    await waitFor(
      async () => (await ctx.box.delivery(report.messageId, agentAddress(coordinator.id)))?.status === 'acked' ? true : undefined,
      'the report to be acknowledged',
    )
    await new Promise(resolve => setTimeout(resolve, 100))
    const events = await parent.session.read()
    expect(events.some(event => event.type === 'user/message' && event.payload.name === `box:${report.messageId}`)).toBe(false)
    expect(events.some(event => event.type === 'turn/start')).toBe(false)
    expect((await ctx.threads.get(child.id))?.state).not.toBe('working')
    // An approval request still reaches the coordinator and wakes it.
    const request = await ctx.box.send({
      sender: agentAddress(child.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: child.id },
      kind: 'request',
      text: 'May I run the tests?',
    })
    await waitFor(
      async () => (await parent.session.read()).some(event => event.type === 'user/message' && event.payload.name === `box:${request.messageId}`) ? true : undefined,
      'the request to reach the coordinator',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reads unread only for the coordinator: a nested thread\'s report still reaches its parent thread', async () => {
  const root = await workspace()
  const ctx = await mount(root, { quietReports: thread => thread.goal.startsWith('[unread]') ? 'unread' : false })
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Plan it', label: 'Plan' })
    const grandchild = await ctx.threads.spawn({ parentId: child.id, goal: '[unread] Part of it', label: 'Part' })
    const parent = await ctx.threads.activate(child.id)
    const report = await ctx.box.send({
      sender: agentAddress(grandchild.id),
      recipients: [agentAddress(child.id)],
      placement: { kind: 'thread', threadId: grandchild.id },
      kind: 'complete',
      text: 'Part done.',
    })
    await waitFor(
      async () => (await parent.session.read()).some(event => event.type === 'user/message' && event.payload.name === `box:${report.messageId}`) ? true : undefined,
      'the report to reach the parent thread',
    )
  } finally {
    await ctx.fiber.dispose()
  }
})

it('answers the user in a thread in place without waking the coordinator', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Explain the result' })
    const parent = await ctx.threads.activate(coordinator.id)
    const question = await ctx.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(child.id)],
      placement: { kind: 'thread', threadId: child.id },
      kind: 'user-thread',
      text: 'Why did you pick that?',
    })
    const reply = await waitFor(
      async () => (await timeline(ctx)).find(entry => entry.kind === 'agent-reply' && entry.sender.id === child.id),
      'the answer in the thread',
    )
    expect(reply.placement).toEqual({ kind: 'thread', threadId: child.id })
    const report = await waitFor(
      async () => (await timeline(ctx)).find(entry => entry.kind === 'complete' && entry.sender.id === child.id),
      'the thread report',
    )
    expect(report.causationId).toBe(question.messageId)
    await waitFor(
      async () => (await ctx.box.delivery(report.messageId, agentAddress(coordinator.id)))?.status === 'acked' ? true : undefined,
      'the report to reach the coordinator',
    )
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await parent.session.read()).some(event => event.type === 'turn/start')).toBe(false)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('wakes the coordinator when a thread needs a decision', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Pick a licence' })
    const request = await ctx.box.send({
      sender: agentAddress(child.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: child.id },
      kind: 'request',
      text: 'MIT or Apache-2.0?',
    })
    await coordinatorRead(ctx, coordinator.id, request.messageId)
    expect((await ctx.threads.get(child.id))?.state).toBe('waiting')
    // The turn a thread started stays out of the main room unless the coordinator speaks on purpose.
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(await roomReplies(ctx, coordinator.id)).toHaveLength(0)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('wakes the coordinator for a report it asked to act on', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Draft the outline', onReport: 'Dispatch the writing thread with the outline' })
    expect((await ctx.threads.get(child.id))?.onReport).toBe('Dispatch the writing thread with the outline')
    const report = await ctx.box.send({
      sender: agentAddress(child.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: child.id },
      kind: 'complete',
      text: 'Outline ready in outline.md.',
    })
    await coordinatorRead(ctx, coordinator.id, report.messageId)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('gives the coordinator the whole report, with no size budget', async () => {
  const long = `Outcome: shipped.\n\n${'Evidence line. '.repeat(200)}`

  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Long work' })
    const report = await ctx.box.send({
      sender: agentAddress(child.id),
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: child.id },
      kind: 'complete',
      text: long,
    })
    await waitFor(
      async () => (await ctx.box.delivery(report.messageId, agentAddress(coordinator.id)))?.status === 'acked' ? true : undefined,
      'the report to reach the coordinator',
    )
    const parent = await ctx.threads.activate(coordinator.id)
    expect(parent.status).toBe('idle')
    // Staged input enters the Session with the next turn.
    await ctx.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'main' },
      kind: 'user-message',
      text: 'Anything new?',
    })
    await waitFor(
      async () => (await timeline(ctx)).some(entry => entry.kind === 'agent-reply' && entry.sender.id === coordinator.id) ? true : undefined,
      'the coordinator answer',
    )
    const input = (await parent.session.read()).find(event => event.type === 'user/message'
      && event.payload.name === `box:${report.messageId}`)
    const content = JSON.stringify(input?.payload)
    // A thread reports what serves the user; the coordinator reads all of it.
    expect(content).toContain('Outcome: shipped.')
    expect(content).toContain('Evidence line. '.repeat(200).trim())
    // The thread keeps the full report for whoever opens it.
    expect((await ctx.threads.get(child.id))?.detail).toBe(long.trim())
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each([
  { requests: 1, fail: false, approval: false, user: false, visible: false },
  { requests: 1, fail: true, approval: false, user: false, visible: false },
  { requests: 2, fail: false, approval: false, user: false, visible: false },
  { requests: 1, fail: false, approval: true, user: false, visible: false },
  { requests: 1, fail: false, approval: false, user: true, visible: true },
])('publishes a coordinator turn only when the user spoke in it: %j', async ({ requests, fail, approval, user, visible }) => {
  let target = ''
  let called = false
  const root = await workspace()
  const ctx = await mount(root, { loop: false, llm: { async complete(messages) {
    if (messages.some(message => message.content.includes('[Request from thread')) && !called) {
      called = true
      return { finishReason: 'tool_calls', toolCalls: [{ id: 'answer-request', name: 'send_thread_message', arguments: {
        thread_id: fail ? 'missing-thread' : target, message: 'Proceed with the investigation.',
      } }] }
    }
    return { finishReason: 'stop', content: 'Please help with the unresolved request.' }
  } } })
  try {
    await ctx.plugin(toolThread)
    const parent = await ctx.threads.ensureRoot(project)
    const agent = await ctx.threads.activate(parent.id)
    for (let index = 0; index < requests; index += 1) {
      const child = await ctx.threads.spawn({ parentId: parent.id, goal: `Question ${index}` })
      if (index === 0) target = child.id
      const request = await ctx.box.send({
        sender: agentAddress(child.id), recipients: [agentAddress(parent.id)],
        placement: { kind: 'thread', threadId: child.id }, kind: 'request', text: 'Need a decision',
      })
      if (approval) {
        const childAgent = await ctx.threads.activate(child.id)
        await childAgent.session.append('meta', { kind: 'approval/delegation', requestId: request.messageId })
      }
      // Stage both inputs in one real Run, without depending on timer races.
      await agent.inject({ messages: [{ role: 'user', name: `box:${request.messageId}`, content: '[Request from thread] Need a decision' }] })
      await ctx.box.markDelivered(request.messageId, agentAddress(parent.id))
      await ctx.box.ack(request.messageId, agentAddress(parent.id))
    }
    if (user) {
      const said = await ctx.box.send({
        sender: USER_ADDRESS, recipients: [agentAddress(parent.id)],
        placement: { kind: 'main' }, kind: 'user-message', text: 'What do they need?',
      })
      await agent.inject({ messages: [{ role: 'user', name: `box:${said.messageId}`, content: 'What do they need?' }] })
      await ctx.box.markDelivered(said.messageId, agentAddress(parent.id))
      await ctx.box.ack(said.messageId, agentAddress(parent.id))
    }
    await ctx.plugin(projectLoop, { projectId: project.id, sweepIntervalMs: 0 })
    await agent.followup({ messages: [] })
    await waitFor(async () => (await agent.session.read()).find(event => event.type === 'turn/end'), 'coordinator Run')
    if (visible) {
      // The reply is published by a queued fiber after the Run ends, so a
      // fixed sleep here loses to a loaded machine; wait for the reply itself.
      await waitFor(async () => (await roomReplies(ctx, parent.id)).length ? true : undefined, 'coordinator reply')
      expect(await roomReplies(ctx, parent.id)).toHaveLength(1)
    } else {
      // Nothing may appear, and absence is only ever observed after a grace
      // window; this one is the settle time the loop needs to publish at all.
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(await roomReplies(ctx, parent.id)).toHaveLength(0)
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

it('attaches artifacts published during a turn to that report', async () => {
  const root = await workspace()
  const ctx = await mount(root)
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Write the report' })
    const hash = 'a'.repeat(64)
    await ctx.blackboard.commit({
      kind: 'artifact',
      id: hash,
      data: { title: 'Report', hash, size: 12, mediaType: 'text/html' },
      author: child.id,
      expectedVersion: null,
    })
    await ctx.box.send({
      sender: agentAddress(coordinator.id),
      recipients: [agentAddress(child.id)],
      placement: { kind: 'main' },
      kind: 'dispatch',
      text: 'Write the report.',
      threadId: child.id,
    })
    const reply = await waitFor(
      async () => (await timeline(ctx)).find(entry => entry.kind === 'complete' && entry.sender.id === child.id),
      'the thread report',
    )
    expect(reply.refs).toEqual([{ artifactId: hash, hash, size: 12, mediaType: 'text/html' }])
    await new Promise(resolve => setTimeout(resolve, 5))
    const revisedHash = 'b'.repeat(64)
    await ctx.blackboard.commit({ kind: 'artifact', id: hash, expectedVersion: 1, author: child.id,
      data: { title: 'Revised report', hash: revisedHash, size: 20, mediaType: 'text/html' } })
    await ctx.box.send({ sender: agentAddress(coordinator.id), recipients: [agentAddress(child.id)],
      placement: { kind: 'thread', threadId: child.id }, kind: 'dispatch', text: 'Revise the report.' })
    const revisedReply = await waitFor(async () => (await timeline(ctx)).find(entry =>
      entry.kind === 'complete' && entry.sender.id === child.id && entry.messageId !== reply.messageId), 'the revised report')
    expect(revisedReply.refs).toEqual([{ artifactId: hash, hash: revisedHash, size: 20, mediaType: 'text/html' }])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('redelivers unacked messages after a restart without re-entering the model', async () => {
  const root = await workspace()
  const first = await mount(root, { loop: false })
  const ids: { coordinator: string; messageId: string } = { coordinator: '', messageId: '' }
  try {
    const coordinator = await first.threads.ensureRoot(project)
    const envelope = await first.box.send({
      sender: USER_ADDRESS,
      recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'main' },
      kind: 'user-message',
      text: 'Delivered after the restart',
    })
    ids.coordinator = coordinator.id
    ids.messageId = envelope.messageId
  } finally {
    await first.fiber.dispose()
  }

  // 第一次挂载时投递到一半（信封已落盘、还没确认）：重启后必须补齐。
  const recovered = await mount(root)
  try {
    const reply = await waitFor(
      async () => (await timeline(recovered)).find(entry => entry.kind === 'agent-reply'),
      'the recovered reply',
    )
    expect(reply).toBeTruthy()
    await waitFor(
      async () => (await recovered.box.delivery(ids.messageId, agentAddress(ids.coordinator)))?.status === 'acked'
        ? true
        : undefined,
      'the delivery to be acked',
    )

    const agent = await recovered.threads.activate(ids.coordinator)
    const events = await agent.session.read()
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
  } finally {
    await recovered.fiber.dispose()
  }

  // 已经确认过的消息不会在第二次恢复里再进入模型。
  const again = await mount(root)
  try {
    // 给恢复扫描一个完整的来回，确认它确实跑了而不是没跑。
    await new Promise(resolve => setTimeout(resolve, 100))
    const agent = await again.threads.activate(ids.coordinator)
    const events = await agent.session.read()
    expect(events.filter(event => event.type === 'user/message')).toHaveLength(1)
    expect((await timeline(again)).filter(entry => entry.kind === 'user-message')).toHaveLength(1)
  } finally {
    await again.fiber.dispose()
  }
})

it('keeps answering the user while a child thread is still running', async () => {
  const root = await workspace()
  // 子 Thread 的模型调用卡在这里，直到测试放行；协调者不受影响。
  let releaseChild: (() => void) | undefined
  const blocking = {
    complete: async (messages: readonly { content?: unknown }[]) => {
      const text = JSON.stringify(messages)
      if (text.includes('Slow child work')) {
        await new Promise<void>(resolve => { releaseChild = resolve })
      }
      return { finishReason: 'stop' as const, content: 'ok' }
    },
  }
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(blackboardLocal, { root: join(root, 'blackboard') })
  await ctx.plugin(boxBlackboard, { projectId: project.id })
  await ctx.plugin(agents)
  await ctx.plugin(threadLocal, { projectId: project.id, root, llm: blocking, permission: 'read-only' })
  await ctx.plugin(projectLoop, { projectId: project.id, sweepIntervalMs: 0 })
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Slow child work' })

    const ask = async (text: string): Promise<void> => {
      await ctx.box.send({
        sender: USER_ADDRESS,
        recipients: [agentAddress(coordinator.id)],
        placement: { kind: 'main' },
        kind: 'user-message',
        text,
      })
    }
    const replies = async (): Promise<number> =>
      (await ctx.box.timeline()).filter(entry =>
        entry.kind === 'agent-reply' && entry.placement.kind === 'main').length

    await ask('first question')
    await waitFor(async () => (await replies()) >= 1 ? true : undefined, 'the first reply')

    // 派一个会卡住的子 Thread：它开始跑之后，主对话必须还能继续。
    await ctx.box.send({
      sender: agentAddress(coordinator.id),
      recipients: [agentAddress(child.id)],
      placement: { kind: 'main' },
      kind: 'dispatch',
      text: 'Slow child work',
      threadId: child.id,
    })
    await waitFor(
      async () => (await ctx.threads.get(child.id))?.state === 'working' ? true : undefined,
      'the child to start',
    )

    await ask('second question')
    await waitFor(async () => (await replies()) >= 2 ? true : undefined, 'the second reply')

    // 子 Thread 放行之后，它的回报照样进协调者的 inbox。
    releaseChild?.()
    const report = await waitFor(
      async () => (await ctx.box.timeline())
        .find(entry => entry.kind === 'complete' && entry.sender.id === child.id),
      'the child report',
    )
    expect(report.recipients).toEqual([agentAddress(coordinator.id)])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('tells the reader who is speaking and what a reply answers', async () => {
  const { renderEnvelope } = await import('../src/index.js')
  const base = { messageId: 'm2', projectId: project.id, recipients: [], refs: [], createdAt: 2 }
  const label = (id: string) => (id === 'c1' ? 'Licence check' : undefined)
  expect(renderEnvelope({ ...base, sender: agentAddress('c1'), placement: { kind: 'thread', threadId: 'c1' }, kind: 'complete', text: 'MIT is fine.' }, { label }))
    .toBe('[Report from thread "Licence check" (c1)]\n\nMIT is fine.')
  const question = { ...base, messageId: 'm1', sender: agentAddress(project.coordinatorId), placement: { kind: 'main' as const }, kind: 'agent-reply' as const, text: 'Ship Friday or Monday?' }
  expect(renderEnvelope({ ...base, sender: USER_ADDRESS, placement: { kind: 'main' }, kind: 'user-message', text: 'Monday.', causationId: 'm1' }, { label, source: question, reader: project.coordinatorId }))
    .toBe('[In reply to your message: "Ship Friday or Monday?"]\n\nMonday.')
  expect(renderEnvelope({ ...base, sender: agentAddress(project.coordinatorId), placement: { kind: 'main' }, kind: 'dispatch', text: 'Brief.' }, { label }))
    .toBe('Brief.')
})

/** A child Thread whose second Run the previous process lost mid-tool. */
async function crashedChild(root: string, call: { name: string; interruption: 'retry' | 'confirm' }) {
  const ctx = await mount(root, { loop: false })
  const parent = await ctx.threads.ensureRoot(project)
  const child = await ctx.threads.spawn({ parentId: parent.id, goal: 'Check service' })
  const agent = await ctx.threads.activate(child.id)
  await agent.followup({ text: 'First' })
  await agent.whenIdle()
  const file = ctx.threads.sessionLog(child.id)
  await ctx.threads.setState(child.id, 'working')
  await ctx.fiber.dispose()
  const log = new SessionLog(file)
  await log.init()
  await log.append('turn/start', { turn: 99, input: 'Second', reason: 'user' })
  await log.append('step/start', { turn: 99, step: 0 })
  await log.append('user/message', { content: 'Second' })
  await log.append('assistant/message', { content: '', toolCalls: [{ id: 'cut', name: call.name, arguments: {} }] })
  await log.append('tool/call', { id: 'cut', name: call.name, arguments: {}, interruption: call.interruption })
  await log.close()
  return { parentId: parent.id, childId: child.id }
}

it('continues a Thread a crash cut off and reports it to its parent', async () => {
  const root = await workspace()
  const { parentId, childId } = await crashedChild(root, { name: 'read_file', interruption: 'retry' })
  const recovered = await mount(root, { llm: { complete: async () => ({ finishReason: 'stop', content: 'Recovered answer' }) } })
  try {
    const report = await waitFor(async () => (await timeline(recovered)).find(entry => entry.kind === 'complete' && entry.text.includes('Recovered answer')), 'recovered report')
    expect(report).toMatchObject({ sender: agentAddress(childId), recipients: [agentAddress(parentId)] })
    await expect.poll(async () => (await recovered.threads.get(childId))?.state).toBe('done')
  } finally {
    await recovered.fiber.dispose()
  }
})

it('blocks a Thread whose cut-off call may already have run, and tells its parent once', async () => {
  const root = await workspace()
  const { parentId, childId } = await crashedChild(root, { name: 'shell', interruption: 'confirm' })
  for (let restart = 0; restart < 2; restart += 1) {
    const recovered = await mount(root)
    try {
      await expect.poll(async () => (await recovered.threads.get(childId))?.state).toBe('blocked')
      const blocked = await waitFor(async () => (await timeline(recovered)).find(entry => entry.kind === 'blocked'), 'blocked report')
      expect(blocked).toMatchObject({ sender: agentAddress(childId), recipients: [agentAddress(parentId)] })
      expect(blocked.text).toContain('shell may already have taken effect')
      expect((await timeline(recovered)).filter(entry => entry.kind === 'blocked')).toHaveLength(1)
    } finally {
      await recovered.fiber.dispose()
    }
  }
})

it('holds thread reports while the coordinator runs, then delivers them as one turn', async () => {
  const root = await workspace()
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const ctx = await mount(root, { batch: { gatherMs: 30, maxGatherMs: 200 }, llm: { async complete() {
    calls += 1
    if (calls === 1) await gate
    return { finishReason: 'stop', content: 'ok' }
  } } })
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const children = [
      await ctx.threads.spawn({ parentId: coordinator.id, goal: 'One' }),
      await ctx.threads.spawn({ parentId: coordinator.id, goal: 'Two' }),
    ]
    const agent = await ctx.threads.activate(coordinator.id)
    await agent.followup({ text: 'Start' })
    await waitFor(async () => agent.status === 'running' ? true : undefined, 'the first turn')
    const sent: BoxEnvelope[] = []
    for (const child of children) {
      sent.push(await ctx.box.send({
        sender: agentAddress(child.id), recipients: [agentAddress(coordinator.id)],
        placement: { kind: 'thread', threadId: child.id }, kind: 'blocked', text: `${child.goal} is blocked`,
      }))
    }
    // The state shows at once, before the batch reaches the coordinator.
    await expect.poll(async () => (await ctx.threads.get(children[0]!.id))?.state).toBe('blocked')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await agent.session.read()).some(event => event.type === 'user/message'
      && event.payload.name === `box:${sent[0]!.messageId}`)).toBe(false)
    release()
    await coordinatorRead(ctx, coordinator.id, sent[1]!.messageId)
    const events = await agent.session.read()
    const turns = events.filter(event => event.type === 'turn/start').length
    expect(turns).toBe(2)
    const second = events.findLastIndex(event => event.type === 'turn/start')
    expect(events.slice(second).filter(event => event.type === 'user/message')).toHaveLength(2)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('takes waiting reports along when the user writes', async () => {
  const root = await workspace()
  const ctx = await mount(root, { batch: { gatherMs: 5_000, maxGatherMs: 5_000 } })
  try {
    const coordinator = await ctx.threads.ensureRoot(project)
    const child = await ctx.threads.spawn({ parentId: coordinator.id, goal: 'One' })
    const report = await ctx.box.send({
      sender: agentAddress(child.id), recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'thread', threadId: child.id }, kind: 'request', text: 'Which licence?',
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const said = await ctx.box.send({
      sender: USER_ADDRESS, recipients: [agentAddress(coordinator.id)],
      placement: { kind: 'main' }, kind: 'user-message', text: 'How is it going?',
    })
    await coordinatorRead(ctx, coordinator.id, report.messageId)
    const events = await (await ctx.threads.activate(coordinator.id)).session.read()
    expect(events.filter(event => event.type === 'turn/start')).toHaveLength(1)
    const names = events.filter(event => event.type === 'user/message').map(event => event.payload.name)
    expect(names).toEqual([`box:${said.messageId}`, `box:${report.messageId}`])
    // The user spoke in that turn, so its answer is in the main room.
    await waitFor(async () => (await roomReplies(ctx, coordinator.id)).length ? true : undefined, 'the answer')
  } finally {
    await ctx.fiber.dispose()
  }
})
