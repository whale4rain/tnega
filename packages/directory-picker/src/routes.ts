import type { IncomingMessage } from 'node:http'
import type { Context } from '@tnega/core'
import { isLoopbackAddress, sendError, sendJson } from '@tnega/web-kit'
import { pickSystemFolder } from './index.js'

/**
 * The native folder picker opens a dialog on the machine the host runs on, so
 * it only serves someone sitting at that machine: a loopback client of a host
 * nobody signs in to. Behind a sign-in (a tnega server) the request may come
 * through a reverse proxy on the same machine and still look loopback.
 */
export function servesFolderPicker(ctx: Context, req: IncomingMessage): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && ctx.webServer.attributes(req).principal === undefined
}

/** The native folder picker, available to loopback clients only. */
export const folderPickerRoutes = {
  name: 'folder-picker-routes',
  inject: ['webServer'],
  apply(ctx: Context): void {
    ctx.fiber.effect(() => ctx.webServer.registerFeature('folderPicker', req => servesFolderPicker(ctx, req)))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'exact',
      method: 'POST',
      path: '/api/folder-picker',
      handler: async (req, res) => {
        if (!servesFolderPicker(ctx, req)) {
          sendError(res, 403, 'folder picker is only available to local clients')
          return
        }
        const path = await pickSystemFolder()
        sendJson(res, 200, path ? { path } : {})
      },
    }))
  },
}
