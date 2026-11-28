import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@tnega/core'
import { readJsonBody, sendError, sendJson, workspaceParam, writeSse, type FeatureCheck } from '@tnega/web-kit'
import { TerminalError, type TerminalEvent, type Terminals } from '@tnega/terminal'

export interface TerminalRoutesConfig {
  /**
   * Whether this request's sender may have a terminal here. By default anyone
   * the guards let through; a server whose work runs elsewhere (a box) says no,
   * because a shell on the server is not where the work is.
   */
  allow?: FeatureCheck
}

/**
 * The Workbench terminal endpoints over `ctx.terminals`, wherever the
 * terminals live; the URLs and the stream shape do not change with the Provider.
 * Announces the `terminal` feature (`GET /api/info`).
 */
export const terminalRoutes = {
  name: 'terminal-routes',
  inject: ['webServer', 'terminals'],
  apply(ctx: Context, config: TerminalRoutesConfig = {}): void {
    const allow: FeatureCheck = config.allow ?? (() => true)
    ctx.fiber.effect(() => ctx.webServer.registerFeature('terminal', allow))
    ctx.fiber.effect(() => ctx.webServer.register({
      kind: 'prefix',
      method: '*',
      path: '/api/terminals',
      handler: async (req, res, url) => {
        if (!await allow(req)) {
          sendError(res, 403, 'terminals are not available here')
          return
        }
        const match = url.pathname.match(/^\/api\/terminals(?:\/([^/]+)(?:\/(stream|input|resize))?)?$/)
        if (!match) {
          sendError(res, 404, 'not found')
          return
        }
        try {
          await handleTerminal(req, res, url, ctx.terminals, match[1], match[2])
        } catch (error) {
          if (!(error instanceof TerminalError)) throw error
          if (!res.headersSent) sendError(res, error.status, error.message)
        }
      },
    }))
  },
}

async function handleTerminal(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  terminals: Terminals,
  id: string | undefined,
  action: string | undefined,
): Promise<void> {
  if (!id) {
    const workspace = workspaceParam(url)
    if (req.method === 'GET') {
      sendJson(res, 200, { terminals: await terminals.list(workspace ?? undefined) })
    } else if (req.method === 'POST') {
      if (!workspace) {
        sendError(res, 400, 'workspace query parameter is required')
        return
      }
      const body = await readJsonBody(req)
      sendJson(res, 200, await terminals.create(workspace, {
        ...(typeof body.cols === 'number' ? { cols: body.cols } : {}),
        ...(typeof body.rows === 'number' ? { rows: body.rows } : {}),
      }))
    } else {
      sendError(res, 405, 'method not allowed')
    }
    return
  }
  if (!action && req.method === 'DELETE') {
    await terminals.close(id)
    sendJson(res, 200, { ok: true })
  } else if (action === 'stream' && req.method === 'GET') {
    const events: TerminalEvent[] = []
    // Attach first so an unknown id fails before the stream opens. The
    // response's close (not the request's) says the client went away, and it
    // can happen while a remote attach is still on its way.
    let open = false
    let gone = false
    let ended = false
    res.on('close', () => { gone = true })
    const send = (event: TerminalEvent) => { if (!res.destroyed && !res.writableEnded) writeSse(res, event) }
    const detach = await terminals.attach(
      id,
      event => { if (open) send(event); else events.push(event) },
      // The machine behind the terminal went away: end the stream so the panel
      // reattaches. Before the headers are out, only note it.
      () => { ended = true; if (open && !res.writableEnded) res.end() },
    )
    if (gone) {
      detach()
      return
    }
    res.on('close', detach)
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders()
    open = true
    for (const event of events) send(event)
    if (ended) res.end()
  } else if (action === 'input' && req.method === 'POST') {
    const body = await readJsonBody(req)
    if (typeof body.data !== 'string') {
      sendError(res, 400, 'data must be a string')
      return
    }
    await terminals.write(id, body.data)
    sendJson(res, 200, { ok: true })
  } else if (action === 'resize' && req.method === 'POST') {
    const body = await readJsonBody(req)
    if (typeof body.cols !== 'number' || typeof body.rows !== 'number') {
      sendError(res, 400, 'cols and rows must be numbers')
      return
    }
    await terminals.resize(id, body.cols, body.rows)
    sendJson(res, 200, { ok: true })
  } else {
    sendError(res, 405, 'method not allowed')
  }
}

