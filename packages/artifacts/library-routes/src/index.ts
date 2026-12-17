import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { LibraryError, type ArtifactLibrary } from '@tnega/library'
import { errorMessage, HttpError, readJsonBody, sendError, sendJson, workspaceParam } from '@tnega/web-kit'

export interface LibraryHandle {
  library: ArtifactLibrary
  dispose(): Promise<void>
}

export interface LibraryRoutesOptions {
  /** Open one workspace's artifacts for one request; composition picks the Provider. */
  openLibrary: (workspace: string, req: IncomingMessage) => Promise<LibraryHandle>
}

function statusOf(error: unknown): number {
  if (error instanceof HttpError) return error.status
  if (error instanceof LibraryError) return error.code === 'LIBRARY_NOT_FOUND' ? 404 : error.code === 'LIBRARY_INVALID' ? 400 : 500
  return 500
}

function idOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'id is required')
  return value
}

function versionOf(value: unknown, required: boolean): number | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, 'version is required')
    return undefined
  }
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1) throw new HttpError(400, 'version must be a whole number from 1')
  return number
}

/**
 * HTTP for a workspace's task artifacts. Every route takes `?workspace=`.
 *
 * - `GET /api/artifacts`: every artifact with its versions, newest change first
 * - `GET /api/artifacts/item?id=` · `GET /api/artifacts/content?id=[&version=]` (the bytes, with their media type)
 * - `POST /api/artifacts/restore` `{id, version}`: a new version with an old one's bytes
 */
export const libraryRoutes = {
  name: 'library-routes',
  inject: ['webServer'],
  apply(ctx: Context, options: LibraryRoutesOptions): void {
    const route = (method: 'GET' | 'POST', path: string, handle: (library: ArtifactLibrary, url: URL, req: IncomingMessage, res: ServerResponse) => Promise<unknown>): void => {
      ctx.fiber.effect(() => ctx.webServer.register({
        kind: 'exact',
        method,
        path,
        handler: async (req: IncomingMessage, res: ServerResponse, url: URL) => {
          const workspace = workspaceParam(url)
          if (!workspace) { sendError(res, 400, 'workspace query parameter is required'); return }
          let opened: LibraryHandle | undefined
          try {
            opened = await options.openLibrary(workspace, req)
            const answer = await handle(opened.library, url, req, res)
            if (answer !== undefined) sendJson(res, 200, answer)
          } catch (error) {
            const status = statusOf(error)
            if (status >= 500) console.warn('[library-routes]', error)
            if (!res.headersSent) sendError(res, status, status >= 500 ? 'artifacts are not available right now' : errorMessage(error))
          } finally {
            await opened?.dispose()
          }
        },
      }))
    }

    route('GET', '/api/artifacts', async library => ({ artifacts: await library.list() }))
    route('GET', '/api/artifacts/item', async (library, url) => library.read(idOf(url.searchParams.get('id'))))
    route('GET', '/api/artifacts/content', async (library, url, _req, res) => {
      const { bytes, version } = await library.content(idOf(url.searchParams.get('id')), versionOf(url.searchParams.get('version'), false))
      res.writeHead(200, {
        'content-type': version.mediaType,
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        // A generated page is shown in a sandboxed frame by the app; opened directly it must not run as this origin.
        'content-security-policy': 'sandbox allow-scripts allow-forms allow-popups',
      })
      res.end(bytes)
      return undefined
    })
    route('POST', '/api/artifacts/restore', async (library, _url, req) => {
      const body = await readJsonBody(req)
      return library.restore(idOf(body.id), versionOf(body.version, true) ?? 1)
    })
  },
}
