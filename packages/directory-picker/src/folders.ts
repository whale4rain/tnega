import { mkdir, readdir, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@tnega/core'
import { readJsonBody, sendError, sendJson, workspaceParam } from '@tnega/web-kit'

/** A folder the person can open or step into. */
export interface FolderEntry {
  name: string
  path: string
}

export interface FolderListing {
  path: string
  /** The folder above, absent at the top of the file system. */
  parent?: string
  folders: FolderEntry[]
}

/** More than this in one folder is cut; the person can type the path instead. */
export const MAX_FOLDERS = 500

/** Child folders of `path`, by name; hidden ones (a leading dot) are left out. */
export async function listFolders(path: string): Promise<FolderListing> {
  const folder = resolve(path)
  const entries = await readdir(folder, { withFileTypes: true })
  const folders = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => ({ name: entry.name, path: join(folder, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
    .slice(0, MAX_FOLDERS)
  const parent = dirname(folder)
  return { path: folder, ...(parent !== folder ? { parent } : {}), folders }
}

/** A new folder's name: one path segment, not `.` or `..`. */
export function folderNameProblem(name: string): string | undefined {
  const trimmed = name.trim()
  if (!trimmed) return 'name the folder'
  if (trimmed.length > 255) return 'the name is too long'
  if (trimmed === '.' || trimmed === '..' || /[/\\\0]/u.test(trimmed)) return 'a folder name cannot contain / or \\'
  return undefined
}

/**
 * Folders on the host's machine, for opening a workspace where no native
 * folder dialog can open: a tnega server, or a browser on another device.
 * The folder is the `workspace` query parameter, so a sign-in guard that
 * scopes workspace routes scopes this too (a member sees only their folder).
 * Without one, a host nobody signs in to starts at the home folder.
 */
export const folderListRoutes = {
  name: 'folder-list-routes',
  inject: ['webServer'],
  apply(ctx: Context): void {
    ctx.fiber.effect(() => ctx.webServer.registerFeature('folderList', () => true))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'GET',
      path: '/api/folders',
      handler: async (req, res, url) => {
        const path = folderParam(ctx, req, res, url)
        if (!path) return
        try {
          sendJson(res, 200, await listFolders(path))
        } catch (error) {
          sendFsError(res, error)
        }
      },
    }))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/folders',
      handler: async (req, res, url) => {
        const parent = folderParam(ctx, req, res, url)
        if (!parent) return
        const body = await readJsonBody(req, 16 * 1024)
        const name = typeof body.name === 'string' ? body.name : ''
        const problem = folderNameProblem(name)
        if (problem) {
          sendError(res, 400, problem)
          return
        }
        const path = join(parent, name.trim())
        try {
          if (!(await stat(parent)).isDirectory()) {
            sendError(res, 400, 'not a folder')
            return
          }
          await mkdir(path)
          sendJson(res, 200, { path })
        } catch (error) {
          sendFsError(res, error)
        }
      },
    }))
  },
}

function folderParam(ctx: Context, req: IncomingMessage, res: ServerResponse, url: URL): string | undefined {
  const given = workspaceParam(url)
  if (!given) {
    // A signed-in person always says which folder: their own is the only start a guard allows.
    if (ctx.webServer.attributes(req).principal) {
      sendError(res, 400, 'workspace query parameter is required')
      return undefined
    }
    return homedir()
  }
  if (!isAbsolute(given)) {
    sendError(res, 400, 'give the full path of the folder')
    return undefined
  }
  return resolve(given)
}

function sendFsError(res: ServerResponse, error: unknown): void {
  const code = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
  if (code === 'ENOENT') sendError(res, 404, 'no such folder')
  else if (code === 'ENOTDIR') sendError(res, 400, 'not a folder')
  else if (code === 'EEXIST') sendError(res, 409, 'a file or folder with that name is already there')
  else if (code === 'EACCES' || code === 'EPERM') sendError(res, 403, 'this folder cannot be opened')
  else throw error
}
