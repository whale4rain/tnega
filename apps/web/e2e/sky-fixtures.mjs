/**
 * Projects for the Sky screenshots (docs/design/app.md, "Sky"): one busy project with every
 * weather, and three smaller ones for All skies. Only installed when a shot asks for them.
 */
const now = Date.now()
const min = 60_000

function thread(projectId, id, label, state, patch = {}) {
  return { id, projectId, label, goal: label, state, depth: 1, parentId: 'coordinator', permission: 'workspace-write', createdAt: now - 50 * min, updatedAt: now - 2 * min, ...patch }
}

function envelope(projectId, id, from, to, kind, text, at) {
  return { messageId: id, projectId, sender: { kind: from === 'user' ? 'user' : 'agent', id: from },
    recipients: [{ kind: to === 'user' ? 'user' : 'agent', id: to }], kind, text, placement: { kind: 'main' }, refs: [], createdAt: at }
}

function project(id, name, threads, extra = {}) {
  const record = { id, name, coordinatorId: 'coordinator', createdAt: now - 3 * 3600_000, updatedAt: now - min }
  const coordinator = { id: 'coordinator', projectId: id, label: 'Coordinator', goal: name, state: 'working', depth: 0, permission: 'read-only', createdAt: now - 3 * 3600_000, updatedAt: now - min }
  const running = Object.fromEntries([['coordinator', true], ...threads.map(item => [item.id, item.state === 'working'])])
  return {
    record,
    snapshot: {
      project: record, coordinatorId: 'coordinator', cursor: 5, running,
      threads: [coordinator, ...threads],
      messages: [
        envelope(id, 'user-1', 'user', 'coordinator', 'user-message', 'Rebuild the project board, make the app work on phones, and benchmark gateway failover. Ask me before any release.', now - 55 * min),
        envelope(id, 'reply-1', 'coordinator', 'user', 'agent-reply', 'Started three tasks. Each runs in its own copy of the repo and opens a PR when done.', now - 54 * min),
      ],
      inboxMessages: extra.reports ?? [], agentMessages: extra.agentMessages ?? [], threadMessages: [],
      memory: [], library: { artifacts: extra.artifacts ?? [], resources: extra.resources ?? [] }, routines: extra.routines ?? [], decisions: extra.decisions ?? [], reactions: [],
    },
  }
}

const P = 'sky'
const frontend = project(P, 'Frontend rebuild', [
  thread(P, 'release', 'Prepare release 0.5.9', 'waiting', { detail: 'Beta or stable?' }),
  thread(P, 'board', 'Redesign the project board', 'working', { checklist: [{ title: 'Editing ThreadList.tsx', status: 'active' }] }),
  thread(P, 'board-helper-1', 'Screenshot helper', 'working', { parentId: 'board', depth: 2 }),
  thread(P, 'board-helper-2', 'Test helper', 'working', { parentId: 'board', depth: 2 }),
  thread(P, 'phones', 'Make the app work on phones', 'working', { checklist: [{ title: 'Starting a browser helper', status: 'active' }] }),
  thread(P, 'phones-helper', 'Browser helper', 'working', { parentId: 'phones', depth: 2, createdAt: now - 2000 }),
  thread(P, 'failover', 'Benchmark failover', 'working', { checklist: [{ title: 'Round 2 of 5', status: 'active' }] }),
  thread(P, 'shutdown', 'Fix slow server shutdown', 'done', { updatedAt: now - 3 * min }),
  thread(P, 'branches', 'Clean up stale branches', 'failed', { detail: '1 branch locked', updatedAt: now - 30 * min }),
], {
  decisions: [{ id: 'decision-release', askedBy: 'coordinator', threadId: 'release', question: 'Beta or stable?', options: [{ label: 'Beta', consequence: 'Tag 0.5.9-beta.1 and publish npm preview.' }, { label: 'Stable', consequence: 'Tag 0.5.9 and ship installers.' }], recommended: 0, state: 'open', createdAt: now - 4 * min }],
  agentMessages: [
    envelope(P, 'm-board', 'coordinator', 'board', 'dispatch', 'Keep rows to one line.', now - 1500),
    envelope(P, 'm-failover', 'failover', 'coordinator', 'progress', 'Round 2 of 5 done.', now - 3000),
  ],
  reports: [envelope(P, 'r-shutdown', 'shutdown', 'coordinator', 'complete', 'Shutdown takes 1.2 s now.', now - 3 * min)],
  resources: [{ kind: 'resource', id: 'pr-131', seq: 3, version: 1, author: 'shutdown', source: { agentId: 'shutdown' }, createdAt: now - 3 * min, updatedAt: now - 3 * min, deleted: false,
    data: { title: 'Fix slow server shutdown', uri: 'https://github.com/example/app/pull/131', git: { kind: 'pull-request', status: 'opened', repo: 'example/app', number: 131 } } }],
  artifacts: [{ kind: 'artifact', id: 'cost', seq: 4, version: 3, author: 'failover', source: {}, createdAt: now - 20 * min, updatedAt: now - 20 * min, deleted: false,
    data: { title: 'Cost report', hash: 'cost-hash', size: 120, mediaType: 'text/html' } }],
  routines: [{ kind: 'routine', id: 'nightly', seq: 5, version: 1, author: 'coordinator', source: {}, createdAt: now - 86_400_000, updatedAt: now - 86_400_000, deleted: false,
    data: { title: 'Nightly e2e run', prompt: 'Run e2e', schedule: { kind: 'daily', time: '02:00' }, enabled: true, nextRunAt: now + 5 * 3600_000 } }],
})

const virga = project('virga', 'Virga', [
  thread('virga', 'slack', 'Slack source', 'waiting', { detail: 'Paste the bot token' }),
  thread('virga', 'github', 'GitHub source', 'working', { checklist: [{ title: 'Running tests', status: 'active' }] }),
])
const gateway = project('gateway', 'Gateway v2', [
  thread('gateway', 'bench', 'Failover benchmark', 'working', { checklist: [{ title: 'Round 2 of 5', status: 'active' }] }),
  thread('gateway', 'deploys', 'Rolling deploys', 'working', { checklist: [{ title: 'Canary at 10%', status: 'active' }] }),
  thread('gateway', 'limit', 'Login limit', 'failed', { detail: 'retry?', updatedAt: now - 10 * min }),
])
const docs = project('docs', 'Docs site', [
  thread('docs', 'e2e', 'Nightly e2e', 'done', { updatedAt: now - 4 * min }),
])

export const skyProjects = [frontend, virga, gateway, docs]
