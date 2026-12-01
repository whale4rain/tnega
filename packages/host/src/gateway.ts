import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Context } from '@tnega/core'
import { gatewayCapability, type GatewayCapabilitySpec } from '@tnega/runtime'
import { errorMessage, sendError, webServer } from '@tnega/web-kit'
import type { WebServer } from './server.js'

export interface GatewayServerOptions extends GatewayCapabilitySpec {
  host?: string
  port?: number
}

/**
 * `tnega server start --role gateway`: the public edge in front of agent
 * nodes (v2 gateway design §2.1). It runs no agent and serves no data of its
 * own: every request is checked at the edge and forwarded to an agent node.
 */
export async function startGatewayServer(options: GatewayServerOptions): Promise<WebServer> {
  const root = new Context()
  await root.plugin(webServer)
  try {
    await root.plugin(gatewayCapability, options)
  } catch (error) {
    await root.fiber.dispose()
    throw error
  }
  const web = root.get('webServer')
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = web.match(req.method ?? 'GET', url.pathname)
      if (match.kind === 'route' || match.kind === 'fallback') await match.handler(req, res, url)
      else sendError(res, 404, 'not found')
    } catch (error) {
      if (!res.headersSent && !res.destroyed) sendError(res, 500, errorMessage(error))
      else res.destroy()
    }
  }
  const server = createServer((req, res) => { void handle(req, res) })
  // Daemons dial a gateway too; splicing them to their node is the next step (v2 gateway §2.6).
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 501 Not Implemented\r\nconnection: close\r\n\r\n')
  })
  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(options.port ?? 0, host, () => {
      server.removeListener('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : options.port ?? 0
  return {
    url: `http://${host}:${port}`,
    port,
    close: async () => {
      server.closeIdleConnections()
      await new Promise<void>(done => {
        server.close(() => done())
        // Streams still open (a run's events) end with the gateway.
        setTimeout(() => server.closeAllConnections(), 1_000).unref()
      })
      await root.fiber.dispose()
    },
  }
}
