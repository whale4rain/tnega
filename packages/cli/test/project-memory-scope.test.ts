import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { LLMAdapter } from '@tnega/agent'
import { ApprovalBroker } from '@tnega/approval-host'
import { projectSessionRoot, workspaceProjectStateRoot } from '@tnega/home'
import { ProjectHost } from '@tnega/project-host'

const hosts: ProjectHost[] = []
const roots: string[] = []
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.dispose()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })))
})

it('gives threads the Project\'s shared records as the memory tool\'s "project" scope', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'tnega-project-memory-'))
  roots.push(workspace, workspaceProjectStateRoot(workspace))
  const seen: Array<{ tools: string[]; system: string }> = []
  const llm: LLMAdapter = { async complete(messages, tools) {
    const system = messages.filter(message => message.role === 'system').map(message => message.content ?? '').join('\n')
    seen.push({ tools: tools.map(tool => tool.schema.name), system })
    const last = messages.at(-1)
    if (last?.role === 'user' && last.content?.includes('Save the plan')) {
      return { content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'save', name: 'memory', arguments: {
        command: 'write', scope: 'project', path: 'plan.md', description: 'Read before planning a release', content: 'Ship M3 first.',
      } }] }
    }
    return { content: 'Done.', finishReason: 'stop' }
  } }
  const host = new ProjectHost({ workspace, llm, permission: 'workspace-write', approvals: new ApprovalBroker() })
  hosts.push(host)
  const record = await host.create({ name: 'Memory' })
  roots.push(projectSessionRoot(workspace, record.id))
  const project = await host.mount(record.id)
  const first = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Plan' })
  await host.sendThreadMessage(record.id, first.id, 'Save the plan')
  await expect.poll(async () => (await project.blackboard.read('memory', 'plan'))?.data, { timeout: 10_000 })
    .toMatchObject({ text: 'Ship M3 first.', description: 'Read before planning a release' })
  const threadTools = seen[0]?.tools ?? []
  expect(threadTools).toContain('memory')
  expect(threadTools).not.toContain('write_memory')

  const second = await project.threads.spawn({ parentId: record.coordinatorId, goal: 'Release' })
  const before = seen.length
  await host.sendThreadMessage(record.id, second.id, 'What is the plan?')
  await expect.poll(() => seen.length, { timeout: 10_000 }).toBeGreaterThan(before)
  expect(seen[before]?.system).toContain('<project-memory>')
  expect(seen[before]?.system).toContain('- plan.md: Read before planning a release')
})
