import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { MEMORY_CORE, MemoryError, parseMemoryFile, type MemoryScope, type MemoryService } from '@tnega/memory'
import { errorMessage, HttpError, readJsonBody, sendError, sendJson, workspaceParam } from '@tnega/web-kit'

/** The scope names a client uses, as in the `memory` tool. */
export type MemoryRouteScope = 'user' | 'workspace'

const SCOPES: Record<MemoryRouteScope, MemoryScope> = { user: 'global', workspace: 'project' }

export interface MemoryRouteHandle {
  memory: MemoryService
  dispose(): Promise<void>
}

export interface MemoryRoutesOptions {
  /**
   * Open the memory of one workspace for one request. Composition picks the
   * provider (and, on a server, the account the request belongs to).
   */
  openMemory: (workspace: string, req: IncomingMessage) => Promise<MemoryRouteHandle>
}

export interface MemoryScopeView {
  scope: MemoryRouteScope
  core: string
  files: Array<{ path: string; description: string; updated?: string; unverified?: boolean; size: number }>
}

export interface MemoryFileView {
  scope: MemoryRouteScope
  path: string
  /** The stored text, frontmatter included. */
  text: string
  description: string
  body: string
  updated?: string
  unverified?: boolean
}

function scopeOf(value: unknown): MemoryScope {
  if (value === 'user' || value === 'workspace') return SCOPES[value]
  throw new HttpError(400, 'scope must be "user" or "workspace"')
}

function stringField(body: Record<string, unknown>, key: string, required = true): string | undefined {
  const value = body[key]
  if (typeof value === 'string') return value
  if (required) throw new HttpError(400, `${key} must be a string`)
  return undefined
}

function statusOf(error: unknown): number {
  if (error instanceof HttpError) return error.status
  if (error instanceof MemoryError) {
    if (error.code === 'MEMORY_NOT_FOUND') return 404
    if (error.code === 'MEMORY_FULL') return 413
    if (error.code === 'MEMORY_INVALID') return 400
  }
  return 500
}

const USER = { author: 'user' } as const

/**
 * HTTP for the memory screens. Every route takes `?workspace=`; edits made
 * here are recorded with the author `user`.
 *
 * - `GET /api/memory`: both scopes, each core and its topic files
 * - `GET /api/memory/file?scope=&path=` · `PUT /api/memory/file` `{scope, path, description?, body}` · `DELETE /api/memory/file?scope=&path=`
 * - `GET /api/memory/history?scope=[&path=][&limit=]` · `GET /api/memory/version?scope=&path=&at=`
 * - `POST /api/memory/restore` `{scope, path, at}`
 * - `GET /api/memory/candidates` · `DELETE /api/memory/candidates` `{ids}`
 */
export const memoryRoutes = {
  name: 'memory-routes',
  inject: ['webServer'],
  apply(ctx: Context, options: MemoryRoutesOptions): void {
    const route = (
      method: 'GET' | 'PUT' | 'POST' | 'DELETE',
      path: string,
      handle: (memory: MemoryService, url: URL, req: IncomingMessage) => Promise<unknown>,
    ): void => {
      ctx.fiber.effect(() => ctx.webServer.register({
        kind: 'exact',
        method,
        path,
        handler: async (req: IncomingMessage, res: ServerResponse, url: URL) => {
          const workspace = workspaceParam(url)
          if (!workspace) { sendError(res, 400, 'workspace query parameter is required'); return }
          let opened: MemoryRouteHandle | undefined
          try {
            opened = await options.openMemory(workspace, req)
            sendJson(res, 200, await handle(opened.memory, url, req))
          } catch (error) {
            const status = statusOf(error)
            // A failure inside the store is logged here, not described to the caller.
            if (status >= 500) console.warn('[memory-routes]', error)
            sendError(res, status, status >= 500 ? 'memory is not available right now' : errorMessage(error))
          } finally {
            await opened?.dispose()
          }
        },
      }))
    }

    route('GET', '/api/memory', async memory => {
      const scopes: MemoryScopeView[] = []
      for (const scope of ['user', 'workspace'] as const) {
        const [core, files] = await Promise.all([memory.read(SCOPES[scope]), memory.list(SCOPES[scope])])
        scopes.push({ scope, core, files })
      }
      return { scopes }
    })

    route('GET', '/api/memory/file', async (memory, url) => {
      const name = url.searchParams.get('scope')
      const scope = scopeOf(name)
      const path = url.searchParams.get('path') ?? ''
      const text = await memory.readFile(scope, path)
      if (text === undefined) throw new MemoryError(`${path} does not exist`, 'MEMORY_NOT_FOUND')
      const topic = path.replace(/^\/+/, '') === MEMORY_CORE ? { description: '', body: text } : parseMemoryFile(text)
      const view: MemoryFileView = {
        scope: name === 'user' ? 'user' : 'workspace',
        path,
        text,
        description: topic.description,
        body: topic.body,
        ...('updated' in topic && topic.updated ? { updated: topic.updated } : {}),
        ...('unverified' in topic && topic.unverified ? { unverified: true } : {}),
      }
      return view
    })

    route('PUT', '/api/memory/file', async (memory, _url, req) => {
      const body = await readJsonBody(req)
      const scope = scopeOf(body.scope)
      const path = stringField(body, 'path') ?? ''
      const description = stringField(body, 'description', false)
      // A person saving a file vouches for it: the unverified mark goes.
      await memory.writeFile(scope, path, { body: stringField(body, 'body') ?? '', ...(description !== undefined ? { description } : {}) }, { ...USER, unverified: false })
      return { ok: true }
    })

    route('DELETE', '/api/memory/file', async (memory, url) => {
      await memory.deleteFile(scopeOf(url.searchParams.get('scope')), url.searchParams.get('path') ?? '', USER)
      return { ok: true }
    })

    route('GET', '/api/memory/history', async (memory, url) => {
      const limit = Number(url.searchParams.get('limit') ?? 50)
      const path = url.searchParams.get('path')
      const entries = await memory.history(
        scopeOf(url.searchParams.get('scope')),
        Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 500) : 50,
        ...(path ? [path] : []),
      )
      return { entries }
    })

    route('GET', '/api/memory/version', async (memory, url) => {
      const text = await memory.previousVersion(scopeOf(url.searchParams.get('scope')), url.searchParams.get('path') ?? '', url.searchParams.get('at') ?? '')
      if (text === undefined) throw new MemoryError('that version is no longer kept', 'MEMORY_NOT_FOUND')
      return { text }
    })

    route('POST', '/api/memory/restore', async (memory, _url, req) => {
      const body = await readJsonBody(req)
      await memory.restore(scopeOf(body.scope), stringField(body, 'path') ?? '', stringField(body, 'at') ?? '', USER)
      return { ok: true }
    })

    route('GET', '/api/memory/candidates', async memory => ({ candidates: await memory.candidates('project') }))

    route('DELETE', '/api/memory/candidates', async (memory, _url, req) => {
      const body = await readJsonBody(req)
      const ids = Array.isArray(body.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
      await memory.clearCandidates('project', ids)
      return { ok: true }
    })
  },
}
