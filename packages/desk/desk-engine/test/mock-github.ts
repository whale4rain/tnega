import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** What the mock GitHub received: one entry per comment request. */
export interface PostedComment {
  repo: string
  number: number
  body: string
  authorization: string | undefined
}

/**
 * A stand-in for GitHub's REST API: it takes issue comments and answers
 * like GitHub does. `failNext` makes the next requests fail with a status.
 */
export async function mockGithub(): Promise<{ apiBase: string; comments: PostedComment[]; failNext: number[]; close(): Promise<void> }> {
  const comments: PostedComment[] = []
  const failNext: number[] = []
  let nextId = 9_000
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const match = /^\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(req.url ?? '')
      if (req.method !== 'POST' || !match?.[1] || !match[2]) {
        res.writeHead(404).end('{"message":"Not Found"}')
        return
      }
      const status = failNext.shift()
      if (status !== undefined) {
        res.writeHead(status, { 'content-type': 'application/json' }).end(status === 403 ? '{"message":"Unable to create comment because issue is locked."}' : '{"message":"Server Error"}')
        return
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const body = typeof parsed === 'object' && parsed !== null && 'body' in parsed && typeof parsed.body === 'string' ? parsed.body : ''
      comments.push({ repo: match[1], number: Number(match[2]), body, authorization: req.headers.authorization })
      nextId += 1
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: nextId, body }))
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  return {
    apiBase: `http://127.0.0.1:${port}`,
    comments,
    failNext,
    close: () => new Promise<void>(done => server.close(() => done())),
  }
}

let commentId = 100

/** A signed `issue_comment` webhook as GitHub sends it. */
export function commentWebhook(secret: string, input: { repo: string; number: number; login: string; body: string; bot?: boolean; id?: number; pull?: boolean }) {
  commentId += 1
  const payload = {
    action: 'created',
    repository: { full_name: input.repo },
    issue: {
      number: input.number,
      title: `Issue ${input.number}`,
      html_url: `https://github.com/${input.repo}/${input.pull ? 'pull' : 'issues'}/${input.number}`,
      ...(input.pull ? { pull_request: {} } : {}),
    },
    comment: {
      id: input.id ?? commentId,
      body: input.body,
      html_url: `https://github.com/${input.repo}/issues/${input.number}#issuecomment-${input.id ?? commentId}`,
      created_at: new Date().toISOString(),
      user: { login: input.login, type: input.bot ? 'Bot' : 'User' },
    },
  }
  const body = Buffer.from(JSON.stringify(payload))
  return {
    headers: {
      'x-github-event': 'issue_comment',
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'content-type': 'application/json',
    },
    body,
  }
}

/** Any signed webhook as GitHub sends it: the event name and its payload. */
export function eventWebhook(secret: string, event: string, payload: Record<string, unknown>) {
  const body = Buffer.from(JSON.stringify(payload))
  return {
    headers: {
      'x-github-event': event,
      'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
      'content-type': 'application/json',
    },
    body,
  }
}
