import { mkdir } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import type { Context, Plugin } from '@tnega/core'
import type { DeskService, SourceRecord } from '@tnega/desk'
import { deskEngine } from '@tnega/desk-engine'
import { deskRoutes } from '@tnega/desk-routes'
import { sourceFeishu } from '@tnega/desk-source-feishu'
import { sourceGithub } from '@tnega/desk-source-github'
import { sourceSlack } from '@tnega/desk-source-slack'
import { sources } from '@tnega/desk-sources'
import { deskStorePg, type SqlClient } from '@tnega/desk-store-pg'
import { deskThreads, type DeskProjectHost } from '@tnega/desk-threads'
import type { ProjectKind, ProjectRecord } from '@tnega/project'
import { deskRouteTools } from '@tnega/tool-desk-route'
import { workTools } from '@tnega/tool-work'

/** Source kinds besides GitHub a server may turn on; `lark` is Feishu's international API. */
export type DeskExtraSource = 'slack' | 'feishu' | 'lark'

/** The secrets in a Desk folder that its Sources write with. */
export const SLACK_BOT_TOKEN_SECRET = 'SLACK_BOT_TOKEN'
export const FEISHU_APP_SECRET = 'FEISHU_APP_SECRET'
const LARK_API = 'https://open.larksuite.com/open-apis'

/** Reads `TNEGA_DESK_SOURCES` (`slack,feishu`); unknown names are a setup mistake and say so. */
export function deskSourcesFrom(value: string | undefined): DeskExtraSource[] {
  const out: DeskExtraSource[] = []
  for (const raw of (value ?? '').split(',')) {
    const name = raw.trim().toLowerCase()
    if (!name || name === 'github') continue
    if (name !== 'slack' && name !== 'feishu' && name !== 'lark') throw new TypeError(`TNEGA_DESK_SOURCES: ${name} is not a Source kind (slack, feishu, lark)`)
    if (!out.includes(name)) out.push(name)
  }
  if (out.includes('feishu') && out.includes('lark')) throw new TypeError('TNEGA_DESK_SOURCES: choose feishu or lark, not both')
  return out
}

/** The Project host calls a Desk needs: find, make and mount its project. */
export interface DeskHost extends DeskProjectHost {
  list(): Promise<ProjectRecord[]>
  create(input: { name: string; kind?: ProjectKind }): Promise<ProjectRecord>
}

export interface DeskCapabilitySpec {
  /** The database the Desk lives in: the server's, with its effects queue. */
  url?: string
  /** A database client the caller owns, instead of `url` (PGlite in tests). */
  sql?: SqlClient
  /** GitHub's REST API, when not `https://api.github.com` (GitHub Enterprise; a test's mock). */
  githubApiBase?: string
  /** How often the engine's pass runs; default 2 s. */
  passMs?: number
  /** The Project host of a folder: the same one the HTTP routes use. */
  host(workspace: string): Promise<DeskHost>
  /** The signed-in person's account and the folder their Desk lives in; `undefined` signed out. */
  owner(req: IncomingMessage): { accountId: string; workspace: string } | undefined
  /** The token replies on GitHub are written with, from the Desk folder's remembered secrets. */
  githubToken(workspace: string): Promise<string | undefined>
  /** Source kinds besides GitHub, from `TNEGA_DESK_SOURCES`; none by default. */
  extraSources?: readonly DeskExtraSource[]
  /** A secret remembered in a Desk folder: the Slack bot token, the Feishu App Secret. */
  secret?(workspace: string, name: string): Promise<string | undefined>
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
    await ctx.plugin(deskStorePg, spec.sql ? { sql: spec.sql } : { ...(spec.url ? { url: spec.url } : {}) })
    await ctx.plugin(sources)
    await ctx.plugin(sourceGithub, {
      token: async (source: SourceRecord) => {
        const desk = await ctx.get('desk', false)?.desk(source.deskId)
        return desk ? await spec.githubToken(desk.workspace) : undefined
      },
      ...(spec.githubApiBase ? { apiBase: spec.githubApiBase } : {}),
    })
    const folderSecret = async (source: SourceRecord, name: string): Promise<string | undefined> => {
      const desk = await ctx.get('desk', false)?.desk(source.deskId)
      return desk ? await spec.secret?.(desk.workspace, name) : undefined
    }
    const extra = spec.extraSources ?? []
    if (extra.includes('slack')) await ctx.plugin(sourceSlack, { token: (source: SourceRecord) => folderSecret(source, SLACK_BOT_TOKEN_SECRET) })
    if (extra.includes('feishu') || extra.includes('lark')) {
      await ctx.plugin(sourceFeishu, {
        appSecret: (source: SourceRecord) => folderSecret(source, FEISHU_APP_SECRET),
        ...(extra.includes('lark') ? { apiBase: LARK_API } : {}),
      })
    }
    await ctx.plugin(deskEngine, spec.passMs !== undefined ? { passMs: spec.passMs } : {})
    await ctx.plugin(deskThreads, { host: spec.host })
    const making = new Map<string, Promise<string>>()
    const deskOf = async (accountId: string, workspace: string): Promise<string> => {
      // An owner's or a new member's folder may not exist yet.
      await mkdir(workspace, { recursive: true })
      const host = await spec.host(workspace)
      const found = (await host.list()).find(record => record.kind === 'desk')
      const record = found ?? await host.create({ name: 'Desk', kind: 'desk' })
      await ctx.get('desk').ensureDesk({ id: record.id, workspace, owner: accountId })
      return record.id
    }
    await ctx.plugin(deskRoutes, {
      available: (req: IncomingMessage) => spec.owner(req) !== undefined,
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

/**
 * The Desk's coordinator and Work tools, for a Project host's `extensions`.
 * Hand them to the hosts before mounting {@link deskCapability}: a Desk effect
 * left from before a restart may make a host as soon as the engine starts.
 */
export function deskProjectExtensions(deskOf: () => DeskService) {
  return [deskRouteTools(deskOf), workTools(deskOf)]
}
