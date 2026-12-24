import { URL } from 'node:url'
import { skyProjects } from './sky-fixtures.mjs'

/** Durable, deliberately short messages: fixtures exercise the real App, not a component harness. */
export const workspace = 'D:/fixture/workspace'
const at = Date.now() - 60_000
export const project = { id: 'project', name: 'Writing site', coordinatorId: 'coordinator', createdAt: at, updatedAt: at }
export const threads = ['coordinator', 'writer', 'research'].map((id, index) => ({
  id, projectId: project.id, label: ['Coordinator', 'Content Writer', 'Research'][index],
  goal: ['Coordinate the project.', 'Write the beginner guide.', 'Review the brief.'][index],
  state: index === 2 ? 'waiting' : 'idle', depth: index ? 1 : 0, ...(index ? { parentId: 'coordinator' } : {}),
  permission: 'read-only', createdAt: at, updatedAt: at,
}))
function message(id, sender, recipients, kind, text, offset, placement = { kind: 'main' }) {
  return { messageId: id, projectId: project.id, sender: { kind: sender === 'user' ? 'user' : 'agent', id: sender },
    recipients: recipients.map(id => ({ kind: id === 'user' ? 'user' : 'agent', id })), kind, text, placement, refs: [], createdAt: at + offset }
}
const messages = [
  message('user-1', 'user', ['coordinator'], 'user-message', 'Build a focused writing site.', 0),
  message('reply-1', 'coordinator', ['user'], 'agent-reply', 'I’ll split the work into two focused tasks.', 1000),
  message('reply-2', 'coordinator', ['user'], 'agent-reply', 'The brief is ready in docs/brief.md.', 2000),
  message('reply-3', 'coordinator', ['user'], 'agent-reply', 'Read the [reference site](https://example.com). Preview at http://localhost:4173.', 3000),
  message('reply-4', 'coordinator', ['user'], 'agent-reply', 'I’ve shared the brief with [Content Writer](#thread:writer) and [Research](#thread:research).', 7000),
]
const communications = [
  message('dispatch-1', 'coordinator', ['writer', 'research'], 'dispatch', 'Use the brief. Keep the scope small.', 4000),
  message('dispatch-2', 'coordinator', ['writer'], 'request', 'Please remove hardware topics.', 5000),
  message('writer-1', 'writer', ['coordinator'], 'progress', 'Draft ready. See docs/brief.md.', 6000),
  message('writer-research', 'writer', ['research'], 'request', 'PRIVATE PAIR: Please review the headings.', 8000),
]
export const lateMessage = message('late-1', 'writer', ['coordinator'], 'progress', 'The shorter draft is ready.', 9000)
export const snapshot = { project, coordinatorId: 'coordinator', cursor: 10, threads, messages,
  inboxMessages: [communications[2]], agentMessages: communications, threadMessages: [
    message('thread-user', 'user', ['writer'], 'user-thread', 'Use short headings.', 10000, { kind: 'thread', threadId: 'writer' }),
    message('thread-reply', 'writer', ['user'], 'agent-reply', 'Done. The headings are shorter.', 11000, { kind: 'thread', threadId: 'writer' }),
  ], memory: [], library: { artifacts: [], resources: [{
    kind: 'resource', id: 'git-push', seq: 3, version: 1, author: 'writer', source: { agentId: 'writer' }, createdAt: at + 6500, updatedAt: at + 6500, deleted: false,
    data: { title: 'Pushed guide-headings', uri: 'https://github.com/example/site/pull/new/guide-headings',
      git: { kind: 'push', status: 'pushed', repo: 'example/site', branch: 'guide-headings' } },
  }] }, routines: [], reactions: [
    { messageId: 'user-1', emoji: '👀', by: { kind: 'agent', id: 'coordinator' }, createdAt: at + 500 },
    { messageId: 'thread-user', emoji: '👍', by: { kind: 'agent', id: 'writer' }, createdAt: at + 10500 },
  ] }
/** Memory for the Memory tab (docs/design/app.md, "Memory"). */
const day = new Date(Date.now()).toISOString().slice(0, 10)
export const memoryScopes = [
  { scope: 'workspace', core: 'Goal: finish the frontend rebuild. Design follows the canvas. Ask before any release. Run tests locally, CI is paused.', files: [
    { path: 'conventions.md', description: 'Read before running tests or preparing a PR', updated: day, unverified: true, size: 210 },
    { path: 'decisions/design.md', description: 'Read before any frontend layout change', updated: day, size: 640 },
    { path: 'decisions/memory.md', description: 'Read when touching memory or the frame', updated: '2026-12-13', size: 420 },
    { path: 'release.md', description: 'Read before tagging or writing CHANGELOG', updated: '2026-12-09', size: 300 },
    { path: 'people.md', description: 'Who owns which package', updated: '2026-11-20', size: 180 },
    { path: 'routines.md', description: 'What the nightly e2e routine checks', updated: '2026-11-02', size: 150 },
  ] },
  { scope: 'user', core: 'Prefers short replies that link the detail.', files: [] },
]
export const memoryHistory = [
  { at: new Date(Date.now() - 2 * 3600_000).toISOString(), by: 'dream', op: 'edit', path: 'conventions.md', before: 'a1', after: 'b1', restorable: true },
  { at: new Date(Date.now() - 5 * 3600_000).toISOString(), by: 'Redesign the project board', op: 'edit', path: 'decisions/design.md', before: 'a2', after: 'b2', restorable: true },
  { at: new Date(Date.now() - 7 * 3600_000).toISOString(), by: 'user', op: 'edit', path: 'MEMORY.md', before: 'a3', after: 'b3', restorable: true },
]
const memoryConventions = '## Tests\n\n- Run one file with `pnpm test -- path/to/file.test.ts`.\n- CI is paused, so run tests locally before a PR.\n\n## Pull requests\n\n- Feature PRs never edit CHANGELOG.md.\n- Conventional Commits, subject under 72 characters.\n'

export const totals = { responses: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, activeMs: 0 }
export const config = { effective: { baseUrl: '', model: 'fixture', modelId: 'fixture' },
  config: { apiKeySet: true, path: 'fixture.json', models: [] }, env: { apiKeySet: false }, apiKeySet: true,
  models: [
    { id: 'fixture', name: 'DeepSeek V4', protocol: 'openai', apiKeySet: true, contextWindow: 128000, reasoningEfforts: ['low', 'medium', 'high'], source: 'provider' },
    { id: 'fixture-flash', name: 'DeepSeek V4 Flash', protocol: 'openai', apiKeySet: true, contextWindow: 128000, reasoningEfforts: [], source: 'provider' },
  ] }
export const session = { id: 'session-fixture', title: 'Short general chat', workspace, createdAt: at, updatedAt: at,
  eventCount: 2, agentType: 'general', mode: 'auto', permission: 'read-only', approvalMode: 'manual' }
const sessionEvents = [
  { id: 'session-user', seq: 1, ts: at, type: 'user/message', payload: { content: 'Review docs/brief.md and the [user reference](https://example.com/user).' } },
  { id: 'session-agent', seq: 2, ts: at + 1000, type: 'assistant/message', payload: { content: 'Done. See docs/brief.md and the [agent reference](https://example.com/agent).' } },
]

/** A coding task with steps, a plan, a helper and changed files: the chat and the side panel's Overview. */
export const workSession = { id: 'session-work', title: 'Fix Safari export button', workspace, createdAt: at, updatedAt: at,
  eventCount: 16, agentType: 'coding', mode: 'auto', permission: 'workspace-write', approvalMode: 'manual' }
const helperId = '0f8f6c1e-3b0a-4a39-9d7e-7f1d2a3b4c5d'
const workEvents = [
  { id: 'w1', seq: 1, ts: at - 300_000, type: 'turn/start', payload: { turn: 1 } },
  { id: 'w2', seq: 2, ts: at - 300_000, type: 'user/message', payload: { content: 'The export button does nothing on Safari. Can you look?' } },
  { id: 'w3', seq: 3, ts: at - 290_000, type: 'plan', payload: { status: 'running', items: [
    { id: 'p1', title: 'Reproduce, find cause, fix, add test', status: 'done' },
    { id: 'p2', title: 'Run Safari e2e tests', status: 'pending' },
    { id: 'p3', title: 'Open a pull request', status: 'pending' },
  ] } },
  { id: 'w4', seq: 4, ts: at - 280_000, type: 'assistant/message', payload: { content: 'Looking at the export code first.', toolCalls: [
    { id: 'c1', name: 'read_file', arguments: { path: 'src/download.ts' } },
    { id: 'c2', name: 'shell', arguments: { command: 'pnpm test download' } },
    { id: 'c3', name: 'spawn_subagent', arguments: { label: 'Reviewer', task: 'Read the diff' } },
  ] } },
  { id: 'w5', seq: 5, ts: at - 279_000, type: 'tool/result', payload: { toolCallId: 'c1', name: 'read_file', ok: true, output: 'export function download() {}', durationMs: 300 } },
  { id: 'w6', seq: 6, ts: at - 270_000, type: 'tool/result', payload: { toolCallId: 'c2', name: 'shell', ok: true, output: 'ok', durationMs: 9000 } },
  { id: 'w7', seq: 7, ts: at - 269_000, type: 'tool/result', payload: { toolCallId: 'c3', name: 'spawn_subagent', ok: true, output: `Started subagent ${helperId}`, durationMs: 100 } },
  { id: 'w8', seq: 8, ts: at - 100_000, type: 'meta', payload: { kind: 'files/edited', files: [{ path: 'src/download.ts', additions: 48, deletions: 9 }, { path: 'src/download.test.ts', additions: 12, deletions: 0 }] } },
  { id: 'w9', seq: 9, ts: at - 60_000, type: 'assistant/message', payload: { content: 'Fixed: the link is created before the blob is ready, so Safari keeps the click.' } },
  { id: 'w10', seq: 10, ts: at - 60_000, type: 'turn/end', payload: { turn: 1, finishReason: 'stop' } },
  { id: 'w11', seq: 11, ts: at - 50_000, type: 'turn/start', payload: { turn: 2 } },
  { id: 'w12', seq: 12, ts: at - 50_000, type: 'user/message', payload: { content: 'Run the Safari e2e tests, then open the PR.' } },
  { id: 'w13', seq: 13, ts: at - 40_000, type: 'assistant/message', payload: { content: '', toolCalls: [{ id: 'c4', name: 'shell', arguments: { command: 'gh pr create --fill' } }] } },
  { id: 'w14', seq: 14, ts: at - 39_000, type: 'tool/result', payload: { toolCallId: 'c4', name: 'shell', ok: true, output: 'https://github.com/example/site/pull/131', durationMs: 2000 } },
  { id: 'w15', seq: 15, ts: at - 30_000, type: 'assistant/message', payload: { content: 'CI failed on the webkit job and dana asked for a finally block. Both are in the Pull request tab.' } },
  { id: 'w16', seq: 16, ts: at - 30_000, type: 'turn/end', payload: { turn: 2, finishReason: 'stop' } },
]

/** A task reviewing someone else's pull request: tnega's draft notes wait beside the diff. */
export const reviewSession = { id: 'session-review', title: 'Review #140 Retry with backoff', workspace, createdAt: at, updatedAt: at,
  eventCount: 6, agentType: 'coding', permission: 'workspace-write', approvalMode: 'manual' }
const REVIEW_URL = 'https://github.com/example/gateway/pull/140'
const reviewEvents = [
  { id: 'v1', seq: 1, ts: at - 200_000, type: 'turn/start', payload: { turn: 1 } },
  { id: 'v2', seq: 2, ts: at - 200_000, type: 'user/message', payload: { content: 'Review sam’s retry PR, #140.' } },
  { id: 'v3', seq: 3, ts: at - 150_000, type: 'assistant/message', payload: { content: '', toolCalls: [{ id: 'r1', name: 'draft_review', arguments: { url: REVIEW_URL,
    summary: 'Sound change. One real risk (no jitter), one nit. Tests cover the happy path only.',
    notes: [
      { path: 'packages/client/src/retry.ts', line: 13, body: 'No jitter: every client that failed together retries together. Add a random 0-20% spread.' },
      { path: 'packages/client/src/retry.ts', line: 19, body: 'Nit: name the 5 in tries = 5.' },
    ] } }] } },
  { id: 'v4', seq: 4, ts: at - 149_000, type: 'tool/result', payload: { toolCallId: 'r1', name: 'draft_review', ok: true, output: { drafted: 2, posted: false }, durationMs: 10 } },
  { id: 'v5', seq: 5, ts: at - 140_000, type: 'assistant/message', payload: { content: 'I read it and left two draft notes on the right. They are not posted: keep, edit or drop them, then submit the review as yours.' } },
  { id: 'v6', seq: 6, ts: at - 140_000, type: 'turn/end', payload: { turn: 1, finishReason: 'stop' } },
]
const reviewDetail = { url: REVIEW_URL, repo: 'example/gateway', number: 140, title: 'Retry with backoff', summary: 'Retries failed requests with exponential backoff.',
  author: 'sam', state: 'open', head: 'sam/retry', base: 'main', files: 4, additions: 118, deletions: 6, mine: false,
  checks: [{ name: 'test', status: 'passed', seconds: 70 }], threads: [], reviews: [], requested: ['you'], readiness: { ready: false, reasons: ['Needs approval'] }, autoMerge: false }
const reviewFiles = [
  { path: 'packages/client/src/retry.ts', status: 'modified', additions: 38, deletions: 2,
    patch: '@@ -12,4 +12,9 @@ export function retryDelay(attempt: number) {\n export function retryDelay(attempt: number) {\n-  return 1000 * attempt\n+  return Math.min(30_000, 500 * 2 ** attempt)\n }\n \n+export async function withRetry(fn: () => Promise<unknown>, tries = 5) {\n+  for (let i = 0; ; i++) {\n+    try { return await fn() } catch (e) {\n+      if (i + 1 >= tries) throw e\n+      await sleep(retryDelay(i))' },
  { path: 'packages/client/test/retry.test.ts', status: 'added', additions: 71, deletions: 0, patch: '@@ -0,0 +1,2 @@\n+import { it } from \'vitest\'\n+it(\'retries\', () => {})' },
  { path: 'packages/client/src/client.ts', status: 'modified', additions: 6, deletions: 4, patch: '@@ -1,2 +1,2 @@\n-import a\n+import b\n x' },
  { path: 'README.md', status: 'modified', additions: 3, deletions: 0, patch: '@@ -1,1 +1,2 @@\n # gateway\n+Retries use backoff.' },
]

/** The pull request the coding task opened: one failing check, one open comment, changes requested. */
export const pullDetail = {
  url: 'https://github.com/example/site/pull/131', repo: 'example/site', number: 131, title: 'fix(web): keep the click gesture in Safari export', summary: 'Creates the link before the blob is ready, so Safari keeps the click gesture.',
  author: 'you', state: 'open', head: 'claude/safari-export', base: 'main', files: 2, additions: 64, deletions: 9, mine: true,
  checks: [
    { name: 'typecheck', status: 'passed', seconds: 42 },
    { name: 'lint', status: 'passed', seconds: 18 },
    { name: 'unit tests', status: 'passed', seconds: 110 },
    { name: 'build', status: 'passed', seconds: 62 },
    { name: 'e2e (webkit)', status: 'failed', seconds: 180, summary: 'export works in Safari', url: 'https://github.com/example/site/actions/runs/1' },
  ],
  threads: [
    { id: 'T1', path: 'download.ts', line: 43, resolved: false, comments: [{ id: 9, author: 'dana', body: 'Should link.remove() run in a finally, so a failed click still cleans up?', at: new Date(at - 1_200_000).toISOString() }] },
    { id: 'T2', path: 'download.ts', line: 12, resolved: true, comments: [] },
    { id: 'T3', path: 'download.test.ts', line: 3, resolved: true, comments: [] },
  ],
  reviews: [{ author: 'dana', state: 'changes', at: new Date(at - 1_200_000).toISOString() }],
  requested: [],
  readiness: { ready: false, reasons: ['1 check failing', 'Changes requested'] },
  autoMerge: false,
}
const pullItem = (over) => ({ url: pullDetail.url, repo: 'example/site', number: 131, title: 'Safari export fix', author: 'you', state: 'open', relation: 'mine',
  updatedAt: new Date(at).toISOString(), checks: { failed: 1, running: 0, total: 5 }, changesRequestedBy: 'dana', approved: false, autoMerge: false,
  readiness: { ready: false, reasons: ['1 check failing', 'Changes requested'] }, ...over })
export const pullList = [
  pullItem({}),
  pullItem({ url: 'https://github.com/example/gateway/pull/140', repo: 'example/gateway', number: 140, title: 'Retry with backoff', author: 'sam', relation: 'review', checks: { failed: 0, running: 0, total: 3 }, changesRequestedBy: undefined, readiness: { ready: false, reasons: ['Needs approval'] } }),
  pullItem({ url: 'https://github.com/example/site/pull/129', number: 129, title: 'Slow shutdown fix', checks: { failed: 0, running: 0, total: 4 }, changesRequestedBy: undefined, approved: true, readiness: { ready: true, reasons: [] } }),
  pullItem({ url: 'https://github.com/example/site/pull/135', number: 135, title: 'Project board redesign', checks: { failed: 0, running: 1, total: 4 }, changesRequestedBy: undefined, autoMerge: true, readiness: { ready: false, reasons: ['1 check running'] } }),
  pullItem({ url: 'https://github.com/example/virga/pull/22', repo: 'example/virga', number: 22, title: 'Desk Slack source', checks: { failed: 0, running: 0, total: 0 }, changesRequestedBy: undefined, readiness: { ready: false, reasons: ['Needs approval'] } }),
]
const composition = (system, tools, user, injected, assistant, results) => ({ system, tools, user, injected, assistant, results })
const workContext = { title: workSession.title, model: 'fixture', window: 128_000, compactAt: 0.8,
  current: { estimate: composition(4_000, 6_000, 3_000, 8_000, 9_000, 36_000), tokens: 66_000, source: 'provider' },
  stats: { turns: 1, steps: 3, userInputs: 1, toolCalls: 3, toolErrors: 0, compactions: 0, promptTokens: 120_000, completionTokens: 4_000, cachedTokens: 90_000, reasoningTokens: 0, pricedSteps: 0 },
  billed: { composition: composition(12_000, 18_000, 9_000, 24_000, 27_000, 30_000), output: 4_000 },
  timing: { activeMs: 240_000, waitingMs: 20_000, thinkingMs: 30_000, respondingMs: 40_000, toolMs: 140_000, otherMs: 10_000 },
  steps: [], turns: [{ turn: 1, start: at - 300_000, end: at - 60_000 }], tools: [], updatedAt: at }

/** Unknown routes are errors, so new app requests require an explicit fixture. */
/** A task that made a page and revised it: the card in chat opens it as a side-panel tab. */
export const artifactSession = { id: 'session-artifact', title: 'Compare model costs', workspace, createdAt: at, updatedAt: at,
  eventCount: 10, agentType: 'coding', permission: 'workspace-write', approvalMode: 'manual' }
const costPage = (rows, extra = '') => `<!doctype html><html><head><style>
body{font:15px/1.55 system-ui,sans-serif;color:#2b2a27;background:#fbfaf7;margin:0;padding:28px 36px}
.k{font-size:11px;letter-spacing:.08em;color:#8a877f;text-transform:uppercase}h1{font:500 26px Georgia,serif;margin:6px 0 10px}
figure{margin:18px 0;padding:16px 18px;background:#f1efe9;border-radius:10px}figcaption{font-weight:600;font-size:13px;margin-bottom:10px}
.r{display:grid;grid-template-columns:110px 1fr;align-items:center;gap:10px;font-size:13px;margin:6px 0}.b{height:12px;background:#9b978d;border-radius:2px}
.b span{font:12px ui-monospace,monospace;margin-left:calc(100% + 8px);white-space:nowrap}h2{font-size:16px;margin:22px 0 6px}
</style></head><body><div class="k">Report · Dec 16</div><h1>Which model should tnega default to?</h1>
<p>Six real tasks, three runs each. DeepSeek Flash finishes 17 of 18 at a third of the cost of V4 Pro; V4 Pro is the only one with 18 of 18.</p>
<figure><figcaption>Cost per finished task</figcaption>${rows.map(([name, cost, width]) => `<div class="r"><span>${name}</span><div class="b" style="width:${width}%"><span>${cost}</span></div></div>`).join('')}</figure>
<h2>Recommendation</h2><p>Default to Flash; switch to V4 Pro for runs with more than 20 steps${extra}.</p></body></html>`
export const artifactVersions = [
  costPage([['V4 Pro', '$1.84', 80], ['Flash', '$0.39', 17], ['GPT-5 mini', '$0.71', 31]]),
  costPage([['V4 Pro', '$2.19', 80], ['Flash', '$0.42', 15], ['Flash, no think', '$0.28', 10], ['GPT-5 mini', '$0.90', 33]]),
  costPage([['V4 Pro', '$2.19', 80], ['Flash', '$0.42', 15], ['Flash, no think', '$0.28', 10], ['GPT-5 mini', '$0.90', 33]], ' and for reviews'),
]
const ARTIFACT_ID = 'cost-report'
export const libraryArtifact = { id: ARTIFACT_ID, title: 'Which model should tnega default to?', sessionId: artifactSession.id, createdAt: new Date(at - 500_000).toISOString(), updatedAt: new Date(at - 20_000).toISOString(),
  versions: [
    { version: 1, hash: 'h1', size: 900, mediaType: 'text/html', at: new Date(at - 500_000).toISOString(), by: 'agent', note: 'First draft: total cost per model' },
    { version: 2, hash: 'h2', size: 980, mediaType: 'text/html', at: new Date(at - 300_000).toISOString(), by: 'agent', note: 'Cost per finished task; added Flash, no think' },
    { version: 3, hash: 'h3', size: 990, mediaType: 'text/html', at: new Date(at - 20_000).toISOString(), by: 'agent', note: 'Added a rule for reviews' },
  ] }
const published = (version) => ({ artifact_id: ARTIFACT_ID, title: libraryArtifact.title, version, media_type: 'text/html', size: 900 })
const artifactEvents = [
  { id: 'a1', seq: 1, ts: at - 560_000, type: 'turn/start', payload: { turn: 1 } },
  { id: 'a2', seq: 2, ts: at - 560_000, type: 'user/message', payload: { content: 'Compare the models on our six real tasks and write it up as a page.' } },
  { id: 'a3', seq: 3, ts: at - 500_000, type: 'assistant/message', payload: { content: '', toolCalls: [{ id: 'p1', name: 'publish_artifact', arguments: { title: libraryArtifact.title, path: 'report.html' } }] } },
  { id: 'a4', seq: 4, ts: at - 499_000, type: 'tool/result', payload: { toolCallId: 'p1', name: 'publish_artifact', ok: true, output: published(1), durationMs: 20 } },
  { id: 'a5', seq: 5, ts: at - 498_000, type: 'assistant/message', payload: { content: 'Flash finishes 17 of 18 at a third of the cost, so I recommend it as the default.' } },
  { id: 'a6', seq: 6, ts: at - 498_000, type: 'turn/end', payload: { turn: 1, finishReason: 'stop' } },
  { id: 'a7', seq: 7, ts: at - 60_000, type: 'turn/start', payload: { turn: 2 } },
  { id: 'a8', seq: 8, ts: at - 60_000, type: 'user/message', payload: { content: 'Show cost per finished task instead.' } },
  { id: 'a9', seq: 9, ts: at - 20_000, type: 'assistant/message', payload: { content: '', toolCalls: [{ id: 'p2', name: 'publish_artifact', arguments: { title: libraryArtifact.title, artifact_id: ARTIFACT_ID, path: 'report.html', note: 'Added a rule for reviews' } }] } },
  { id: 'a10', seq: 10, ts: at - 19_000, type: 'tool/result', payload: { toolCallId: 'p2', name: 'publish_artifact', ok: true, output: published(3), durationMs: 20 } },
  { id: 'a11', seq: 11, ts: at - 18_000, type: 'assistant/message', payload: { content: 'Done in v3. I also added a rule for reviews.' } },
  { id: 'a12', seq: 12, ts: at - 18_000, type: 'turn/end', payload: { turn: 2, finishReason: 'stop' } },
]

/** `skies`: also list the Sky screenshot projects (sky-fixtures.mjs). */
export async function installFixtures(context, { skies = false } = {}) {
  const unexpected = []
  const navigation = []
  const streamCursors = []
  const reactions = []
  let deliverLate = false
  let delivered = false
  let longHistory = false
  await context.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    const method = request.method()
    const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) })
    const skyProject = skies ? skyProjects.find(item => path.startsWith(`/api/projects/${item.record.id}`)) : undefined
    if (skyProject && method === 'GET') {
      const base = `/api/projects/${skyProject.record.id}`
      if (path === `${base}/stream`) return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ type: 'heartbeat', at: Date.now() })}\n\n` })
      if (path === `${base}/usage`) return json({ total: totals, since: totals, byThread: [] })
      if (path === base) return json(skyProject.snapshot)
      const thread = skyProject.snapshot.threads.find(item => path === `${base}/threads/${item.id}`)
      if (thread) return json({ thread, events: [] })
    }
    if (path === '/api/projects/project/stream' && method === 'GET') {
      streamCursors.push(Number(url.searchParams.get('after')))
      if (deliverLate) delivered = true
      const events = deliverLate ? [lateMessage, lateMessage].map(envelope => ({ type: 'message', seq: 11, envelope })) : [{ type: 'heartbeat', at: Date.now() }]
      return route.fulfill({ contentType: 'text/event-stream', body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') })
    }
    if (path === '/api/browser/live' && method === 'GET') return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"tabs","tabs":[]}\n\n' })
    if (path === '/api/browser/navigate' && method === 'POST') { navigation.push(request.postDataJSON().url); return json({}) }
    if (path === '/api/browser/viewport' && method === 'POST') return json({})
    const reaction = /^\/api\/projects\/project\/messages\/([^/]+)\/reactions$/.exec(path)
    if (reaction && method === 'POST') { reactions.push({ messageId: reaction[1], ...request.postDataJSON() }); return json({ reaction: null }) }
    if (path.startsWith('/api/pulls/') && method === 'POST') return json({ ok: true })
    if (method === 'GET') {
      if (path === '/api/config') return json(config)
      if (path === '/api/memory') return json({ scopes: memoryScopes })
      if (path === '/api/pulls') return json({ pulls: pullList })
      if (path === '/api/pulls/view') return json(url.searchParams.get('url') === REVIEW_URL ? reviewDetail : pullDetail)
      if (path === '/api/pulls/files') return json({ files: url.searchParams.get('url') === REVIEW_URL ? reviewFiles : [] })
      if (path === '/api/sessions/session-review') return json({ summary: reviewSession, events: reviewEvents, surface: reviewEvents,
        context: { tokens: 20_000, limit: 128_000, ratio: 0.16 }, metrics: totals, usage: totals, running: false })
      if (path === '/api/sessions/session-review/jobs') return json({ jobs: [] })
      if (path === '/api/sessions/session-review/questions') return json({ questions: [] })
      if (path === '/api/sessions/session-review/coding/commands') return json({ commands: [] })
      if (path === '/api/sessions/session-artifact') return json({ summary: artifactSession, events: artifactEvents, surface: artifactEvents,
        context: { tokens: 30_000, limit: 128_000, ratio: 0.23 }, metrics: totals, usage: totals, running: false })
      if (path === '/api/sessions/session-artifact/jobs') return json({ jobs: [] })
      if (path === '/api/sessions/session-artifact/questions') return json({ questions: [] })
      if (path === '/api/sessions/session-artifact/coding/commands') return json({ commands: [] })
      if (path === '/api/artifacts') return json({ artifacts: [libraryArtifact] })
      if (path === '/api/artifacts/item') return json(libraryArtifact)
      if (path === '/api/artifacts/content') {
        const version = Number(url.searchParams.get('version') ?? 3)
        return route.fulfill({ contentType: 'text/html', body: artifactVersions[version - 1] ?? artifactVersions[2] })
      }
      if (path === '/api/memory/history') {
        const file = url.searchParams.get('path')
        return json({ entries: memoryHistory.filter(entry => !file || entry.path === file) })
      }
      if (path === '/api/memory/file') {
        const file = url.searchParams.get('path')
        return json(file === 'MEMORY.md'
          ? { scope: 'workspace', path: file, text: memoryScopes[0].core, description: '', body: memoryScopes[0].core }
          : { scope: 'workspace', path: file, text: '', description: 'Read before running tests or preparing a PR', body: memoryConventions, unverified: true })
      }
      // This computer's own tnega: everything a local host offers.
      if (path === '/api/info') return json({ name: 'tnega', protocol: 1, features: { folderPicker: true, folderList: false, terminal: true, browser: true, signIn: false, speech: true, voice: true } })
      if (path === '/api/speech') return json({ provider: 'deepseek', label: 'DeepSeek', ready: true, limits: { maxSeconds: 120, maxBytes: 8388608, formats: ['audio/wav', 'audio/ogg'], voices: ['stella', 'tide'] } })
      // Local host without accounts, and nothing missing to install: hints stay out of the walk.
      if (path === '/api/auth/session') return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'Not found' }) })
      if (path === '/api/sandbox/setup') return json({ mxc: 'unsupported', install: { command: '', url: '' } })
      if (path === '/api/computer/setup') return json({ driver: 'installed', install: { command: '', url: '' } })
      if (path === '/api/workspaces') return json({ workspaces: [workspace] })
      if (path === '/api/servers') return json({ servers: [] })
      if (path === '/api/sessions') return json({ sessions: [session, workSession, reviewSession, artifactSession] })
      if (path === '/api/sessions/session-fixture') return json({ summary: session, events: sessionEvents, surface: sessionEvents,
        context: { tokens: 40, limit: 10000, ratio: 0.004 }, metrics: totals, usage: totals, running: false })
      if (path === '/api/sessions/session-fixture/jobs') return json({ jobs: [] })
      if (path === '/api/context') return json(url.searchParams.get('session') === 'session-work' ? workContext : { ...workContext, title: session.title, current: { ...workContext.current, tokens: 40 } })
      if (path === '/api/sessions/session-work') return json({ summary: workSession, events: workEvents, surface: workEvents,
        context: { tokens: 66_000, limit: 128_000, ratio: 0.52 }, metrics: totals, usage: totals, running: false })
      if (path === '/api/sessions/session-work/jobs') return json({ jobs: [] })
      if (path === '/api/sessions/session-work/questions') return json({ questions: [] })
      if (path === '/api/sessions/session-work/coding/commands') return json({ commands: [] })
      if (path === `/api/sessions/${helperId}`) return json({ summary: { ...workSession, id: helperId, title: 'Reviewer' }, events: [], surface: [], context: { tokens: 0, limit: 0, ratio: 0 }, metrics: totals, usage: totals, running: false })
      if (path === '/api/sessions/session-fixture/questions') return json({ questions: [] })
      // Before the saved General Session arrives, the App briefly consults the draft coding settings.
      if (path === '/api/sessions/session-fixture/coding/commands') return json({ commands: [] })
      if (path === '/api/projects') {
        const threadList = threads.filter(thread => thread.depth === 1).map(thread => ({ id: thread.id, label: thread.label, state: thread.state, working: false, updatedAt: thread.updatedAt,
          ...(thread.state === 'waiting' ? { detail: 'Which headings should stay?' } : {}) }))
        const extra = skies ? skyProjects.map(item => ({ ...item.record, threads: { waiting: 0, failed: 0, working: 0 }, threadList: [] })) : []
        return json({ projects: [...extra, { ...project, threads: { waiting: 1, failed: 0, working: 0 }, threadList }] })
      }
      if (path === '/api/projects/project') {
        const history = longHistory ? Array.from({ length: 60 }, (_, index) => message(`history-${index}`, index % 2 ? 'writer' : 'coordinator', [index % 2 ? 'coordinator' : 'writer'], 'progress', `History message ${index}: one concise update.`, 12000 + index * 1000)) : []
        return json({ ...snapshot, cursor: delivered ? 11 : 10, agentMessages: [...snapshot.agentMessages, ...(delivered ? [lateMessage] : []), ...history] })
      }
      if (path === '/api/projects/project/usage') return json({ total: totals, since: totals, byThread: [] })
      if (path === '/api/usage') return json({ today: totals, week: totals, total: totals, byModel: [], sessions: 0, responses: [] })
      if (path === '/api/changes') return json({ git: true, branch: 'fixture', files: [] })
      if (path === '/api/processes') return json({ processes: [] })
      if (path === '/api/browser') return json({ available: true })
      if (path === '/api/files/tree') {
        const directory = url.searchParams.get('path') ?? ''
        return json({ path: directory, entries: directory === '' ? [{ name: 'docs', path: 'docs', type: 'dir' }] : directory === 'docs' ? [{ name: 'brief.md', path: 'docs/brief.md', type: 'file', size: 28 }] : [] })
      }
      if (path === '/api/files/text' && url.searchParams.get('path') === 'docs/brief.md') return json({ path: 'docs/brief.md', content: '# Short writing brief\n\nUse short headings.\n', size: 45, mtimeMs: at })
      const thread = threads.find(thread => path === `/api/projects/project/threads/${thread.id}`)
      if (thread) return json({ thread, events: [] })
    }
    unexpected.push(`${method} ${path}${url.search}`)
    return route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ error: `Missing E2E fixture: ${method} ${path}` }) })
  })
  return { unexpected, navigation, streamCursors, reactions, releaseLate: () => { deliverLate = true }, expandHistory: () => { longHistory = true } }
}
