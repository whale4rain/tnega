import type { IncomingMessage } from 'node:http'
import type { Context, Plugin } from '@tnega/core'
import type { DeskService, SourceRecord } from '@tnega/desk'
import { deskEngine } from '@tnega/desk-engine'
import { deskRoutes } from '@tnega/desk-routes'
import { sourceGithub } from '@tnega/desk-source-github'
import { sources } from '@tnega/desk-sources'
import { deskStorePg } from '@tnega/desk-store-pg'
import { deskThreads, type DeskProjectHost } from '@tnega/desk-threads'
import type { ProjectKind, ProjectRecord } from '@tnega/project'
import { deskRouteTools } from '@tnega/tool-desk-route'
import { workTools } from '@tnega/tool-work'

/** The Project host calls a Desk needs: find, make and mount its project. */
export interface DeskHost extends DeskProjectHost {
  list(): Promise<ProjectRecord[]>
  create(input: { name: string; kind?: ProjectKind }): Promise<ProjectRecord>
}

export interface DeskCapabilitySpec {
  /** The database the Desk lives in: the server's, with its effects queue. */
  url: string
  /** The Project host of a folder: the same one the HTTP routes use. */
  host(workspace: string): Promise<DeskHost>
  /** The signed-in person's account and the folder their Desk lives in; `undefined` signed out. */
  owner(req: IncomingMessage): { accountId: string; workspace: string } | undefined
  /** The token replies on GitHub are written with, from the Desk folder's remembered secrets. */
  githubToken(workspace: string): Promise<string | undefined>
}

/**
 * The super-agent Desk on a server (docs/plans/super-agent-backend.md, SA0 +
 * SA1): its Postgres store, the Source kinds (GitHub), the engine, the
 * executor adapter that reaches the Desk's project, and its routes. Needs
 * `ctx.effects` and `ctx.webServer`. The Project host gets the Desk's tools
 * through {@link deskProjectExtensions}.
 *
 * A person's Desk is made on first use: a project of kind `desk` in their
 * folder, whose id is the Desk's id.
 */
export const deskCapability: Plugin = {
  name: 'capability:desk',
  async apply(ctx: Context, spec: DeskCapabilitySpec) {
    await ctx.plugin(deskStorePg, { url: spec.url })
    await ctx.plugin(sources)
    await ctx.plugin(sourceGithub, {
      token: async (source: SourceRecord) => {
        const desk = await ctx.get('desk', false)?.desk(source.deskId)
        return desk ? await spec.githubToken(desk.workspace) : undefined
      },
    })
    await ctx.plugin(deskEngine)
    await ctx.plugin(deskThreads, { host: spec.host })
    const making = new Map<string, Promise<string>>()
    const deskOf = async (accountId: string, workspace: string): Promise<string> => {
      const host = await spec.host(workspace)
      const found = (await host.list()).find(record => record.kind === 'desk')
      const record = found ?? await host.create({ name: 'Desk', kind: 'desk' })
      await ctx.get('desk').ensureDesk({ id: record.id, workspace, owner: accountId })
      return record.id
    }
    await ctx.plugin(deskRoutes, {
      deskFor: async (req: IncomingMessage) => {
        const owner = spec.owner(req)
        if (!owner) return undefined
        // One Desk per account: two first requests at once make one.
        let pending = making.get(owner.accountId)
        if (!pending) {
          pending = deskOf(owner.accountId, owner.workspace)
          making.set(owner.accountId, pending)
          void pending.finally(() => { if (making.get(owner.accountId) === pending) making.delete(owner.accountId) }).catch(() => undefined)
        }
        return await pending
      },
    })
  },
}

/** The Desk's coordinator and Work tools, for a Project host's `extensions`. */
export function deskProjectExtensions(desk: DeskService) {
  return [deskRouteTools(desk), workTools(desk)]
}
