import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { PullsError, parsePullUrl, type PullAuth, type PullDraftComment, type PullMergeMethod, type PullsService, type PullVerdict } from '@tnega/pulls'
import { errorMessage, HttpError, readJsonBody, sendError, sendJson, workspaceParam } from '@tnega/web-kit'

export interface PullsRoutesOptions {
  /**
   * The asker's GitHub token for one request, or `undefined` when they have
   * none. Composition says where it comes from.
   */
  token: (workspace: string, req: IncomingMessage) => Promise<string | undefined>
}

/** The answer when no token was found: the client shows how to add one. */
export const NO_TOKEN = 'No GitHub key: save a GITHUB_TOKEN secret for this folder, or sign in with gh'

function statusOf(error: unknown): number {
  if (error instanceof HttpError) return error.status
  if (error instanceof PullsError) {
    if (error.code === 'PULLS_NOT_FOUND') return 404
    if (error.code === 'PULLS_FORBIDDEN') return 403
    if (error.code === 'PULLS_INVALID') return 400
    return 502
  }
  return 500
}

function stringOf(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${key} must be a non-empty string`)
  return value
}

function urlOf(value: unknown): string {
  if (typeof value !== 'string' || !parsePullUrl(value)) throw new HttpError(400, 'url must be a GitHub pull request link')
  return value
}

function methodOf(value: unknown): PullMergeMethod {
  if (value === undefined) return 'squash'
  if (value === 'squash' || value === 'merge' || value === 'rebase') return value
  throw new HttpError(400, 'method must be "squash", "merge" or "rebase"')
}

function verdictOf(value: unknown): PullVerdict {
  if (value === 'comment' || value === 'approve' || value === 'request-changes') return value
  throw new HttpError(400, 'verdict must be "comment", "approve" or "request-changes"')
}

function commentsOf(value: unknown): PullDraftComment[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new HttpError(400, 'comments must be a list')
  return value.map(each => {
    const path: unknown = typeof each === 'object' && each !== null ? Reflect.get(each, 'path') : undefined
    const line: unknown = typeof each === 'object' && each !== null ? Reflect.get(each, 'line') : undefined
    const body: unknown = typeof each === 'object' && each !== null ? Reflect.get(each, 'body') : undefined
    if (
      typeof path !== 'string' || !path.trim()
      || typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0
      || typeof body !== 'string' || !body.trim()
    ) {
      throw new HttpError(400, 'each comment needs a non-empty path, positive integer line, and body')
    }
    return { path, line, body }
  })
}

/**
 * HTTP for pull requests. Every route takes `?workspace=` (it picks whose
 * token to use) and acts only because a person pressed something.
 *
 * - `GET /api/pulls`: open pull requests the person opened or is asked to review
 * - `GET /api/pulls/view?url=`: one pull request with checks, threads and readiness · `GET /api/pulls/files?url=`: its changed files and diffs
 * - `POST /api/pulls/merge` `{url, method?}` · `POST /api/pulls/auto-merge` `{url, on, method?}` · `POST /api/pulls/close` `{url}`
 * - `POST /api/pulls/reply` `{url, commentId, body}` · `POST /api/pulls/resolve` `{url, threadId, resolved?}`
 * - `POST /api/pulls/review` `{url, verdict, body?, comments?}`
 */
export const pullsRoutes = {
  name: 'pulls-routes',
  inject: ['webServer', 'pulls'],
  apply(ctx: Context, options: PullsRoutesOptions): void {
    const route = (
      method: 'GET' | 'POST',
      path: string,
      handle: (pulls: PullsService, auth: PullAuth, url: URL, body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
    ): void => {
      ctx.fiber.effect(() => ctx.webServer.register({
        kind: 'exact',
        method,
        path,
        handler: async (req: IncomingMessage, res: ServerResponse, url: URL) => {
          const workspace = workspaceParam(url)
          if (!workspace) { sendError(res, 400, 'workspace query parameter is required'); return }
          const abort = new AbortController()
          const cancel = () => { if (!res.writableEnded) abort.abort() }
          req.once('close', cancel)
          res.once('close', cancel)
          try {
            const body = method === 'POST' ? await readJsonBody(req) : {}
            const token = await options.token(workspace, req)
            // Use 412 (not 401): server-links treats upstream 401 as a revoked tnega session token.
            if (!token) { sendError(res, 412, NO_TOKEN); return }
            sendJson(res, 200, (await handle(ctx.pulls, { token }, url, body, abort.signal)) ?? { ok: true })
          } catch (error) {
            if (abort.signal.aborted && res.writableEnded) return
            const status = statusOf(error)
            if (status >= 500) console.warn('[pulls-routes]', error)
            sendError(res, status, status === 500 ? 'GitHub is not reachable right now' : errorMessage(error))
          } finally {
            req.off('close', cancel)
            res.off('close', cancel)
          }
        },
      }))
    }

    route('GET', '/api/pulls', async (pulls, auth, _url, _body, signal) => ({ pulls: await pulls.list(auth, signal) }))
    route('GET', '/api/pulls/view', async (pulls, auth, url, _body, signal) => pulls.view(auth, urlOf(url.searchParams.get('url')), signal))
    route('GET', '/api/pulls/files', async (pulls, auth, url, _body, signal) => ({ files: await pulls.files(auth, urlOf(url.searchParams.get('url')), signal) }))
    route('POST', '/api/pulls/merge', async (pulls, auth, _url, body) => {
      await pulls.merge(auth, urlOf(body.url), methodOf(body.method))
    })
    route('POST', '/api/pulls/auto-merge', async (pulls, auth, _url, body) => {
      await pulls.mergeWhenReady(auth, urlOf(body.url), body.on !== false, methodOf(body.method))
    })
    route('POST', '/api/pulls/close', async (pulls, auth, _url, body) => {
      await pulls.close(auth, urlOf(body.url))
    })
    route('POST', '/api/pulls/reply', async (pulls, auth, _url, body) => {
      const commentId = body.commentId
      if (typeof commentId !== 'number' || !Number.isSafeInteger(commentId) || commentId <= 0) {
        throw new HttpError(400, 'commentId must be a positive integer')
      }
      await pulls.reply(auth, urlOf(body.url), commentId, stringOf(body, 'body'))
    })
    route('POST', '/api/pulls/resolve', async (pulls, auth, _url, body) => {
      await pulls.resolve(auth, urlOf(body.url), stringOf(body, 'threadId'), body.resolved !== false)
    })
    route('POST', '/api/pulls/review', async (pulls, auth, _url, body) => {
      const verdict = verdictOf(body.verdict)
      const text = typeof body.body === 'string' ? body.body : ''
      const comments = commentsOf(body.comments)
      if (verdict !== 'approve' && !text.trim() && comments.length === 0) {
        throw new HttpError(400, 'review requires a summary or at least one comment')
      }
      await pulls.review(auth, urlOf(body.url), { verdict, body: text, comments })
    })
  },
}
