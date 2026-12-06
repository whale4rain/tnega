import type { Context, Plugin } from '@tnega/core'
import { serverLinks } from '@tnega/server-links'

/**
 * This computer's host linking tnega servers, so their sessions list next to
 * its own (Settings → Servers). Needs `ctx.webServer`. A server, which asks
 * people to sign in, does not mount it: it does not link other servers.
 */
export const serverLinksCapability: Plugin = {
  name: 'capability:server-links',
  async apply(ctx: Context) {
    await ctx.plugin(serverLinks)
  },
}
