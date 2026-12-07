import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import pg from 'pg'
import type { Context, Plugin } from '@tnega/core'
import { accountsPg, bootstrapAccountTables, poolClient, type SqlClient } from '@tnega/accounts-pg'
import type { Principal } from '@tnega/accounts'
import { gateway } from '@tnega/gateway'
import { bootstrapMachineTables, boxKeyOfDaemon } from '@tnega/machine-pool'
import { bootstrapLeaseTables, leasesPg } from '@tnega/leases-pg'
import { leaseKeys } from '@tnega/leases'
import type { DaemonAdmission } from '@tnega/daemon-gateway'
import type { DaemonLink } from '@tnega/daemon-protocol'
import { MISDIRECTED, OWNER_HEADER } from '@tnega/gateway-routing'
import { peerRole, serverTlsOptions, type NodeTls } from '@tnega/mtls'
import type { TlsOptions } from 'node:tls'

export type { NodeTls } from '@tnega/mtls'
import { ownerGuard, type OwnerGuardConfig } from '@tnega/owner-guard'

/**
 * The roles of a server process (v2 gateway design §2.1):
 *
 * - `all` (default): one process does everything, as before; no private door.
 * - `agent`: runs the work, listens only on the private network (mTLS), and
 *   serves a workspace only while it owns its key ({@link agentNodeCapability}).
 * - `gateway`: the public edge; checks tokens and forwards
 *   ({@link gatewayCapability}). Holds no key but its certificate, and its
 *   database login only reads ({@link provisionGatewayRole}).
 */
export type ServerRole = 'gateway' | 'agent' | 'all'

export function isServerRole(value: unknown): value is ServerRole {
  return value === 'gateway' || value === 'agent' || value === 'all'
}

/** This process as a node of the cluster: its role and where gateways reach it. */
export interface NodeSpec {
  role: 'agent' | 'all'
  /** `https://10.0.0.5:8766`: an agent node's private door. */
  internalUrl?: string
}

/** Whether a request reached this agent node from a gateway: a connection with a gateway's certificate. */
export function fromGateway(req: IncomingMessage): boolean {
  return peerRole(req.socket) === 'gateway'
}

/** An agent node's door: only connections with a certificate from the private CA. */
export function agentNodeTlsOptions(tls: NodeTls): TlsOptions {
  return serverTlsOptions(tls)
}

/**
 * What an agent node adds to a server host: the owner guard, after sign-in.
 * Mount after `accountsCapability` and `controlCapability` (it needs the
 * person and `ctx.leases`).
 */
export const agentNodeCapability: Plugin = {
  name: 'capability:agent-node',
  async apply(ctx: Context, config: OwnerGuardConfig = {}) {
    await ctx.plugin(ownerGuard, config)
  },
}

/**
 * Which daemons an agent node takes (v2 gateway §2.6): those whose key it
 * owns or can claim (a box's key, else `device:<id>`). The key is held while
 * the link is open; if this node loses it, the link closes so the daemon
 * dials again and the gateway splices it to the new owner. Pass as the daemon
 * door's `admit` on an agent node; it needs `ctx.ownedKeys` by the time a
 * daemon dials.
 */
export function ownedDaemonAdmit(ctx: Context): (principal: Principal, req: IncomingMessage) => Promise<DaemonAdmission> {
  return async (principal, req) => {
    // Daemons reach an agent node only through a gateway, never from another node's certificate.
    if (!fromGateway(req)) return { refuse: { status: 403, reason: 'daemons reach this node through a gateway' } }
    const keys = ctx.get('ownedKeys')
    const pool = ctx.get('machinePool', false)
    let box: { key: string; workspace: string } | undefined
    try {
      box = await pool?.boxOfDaemon(principal.device.id)
    } catch {
      // Not knowing whose box this is, never take it under another key: the daemon dials again.
      return { refuse: { status: 503, reason: 'could not look up this daemon; try again shortly' } }
    }
    const key = box?.key ?? leaseKeys.device(principal.device.id)
    let link: DaemonLink | undefined
    let lost = false
    const held = await keys.hold(key, () => {
      lost = true
      link?.close('this server no longer serves this daemon; dial again')
    }, box?.workspace)
    if (!held.held) {
      return { refuse: { status: MISDIRECTED, reason: 'another node serves this daemon', headers: held.owner ? { [OWNER_HEADER]: held.owner } : {} } }
    }
    return {
      accepted: accepted => {
        link = accepted
        accepted.onClose(() => held.release())
        if (lost) accepted.close('this server no longer serves this daemon; dial again')
      },
      abandon: () => held.release(),
    }
  }
}

export interface GatewayCapabilitySpec {
  /** The gateway's read-only database login (`TNEGA_GATEWAY_DATABASE_URL`). */
  url?: string
  /** A client the caller owns (PGlite in tests). Wins over `url`. */
  sql?: SqlClient
  tls: NodeTls
  trustProxy?: boolean
}

/**
 * A gateway process's scope (needs `ctx.webServer`): read-only views of the
 * token tables and of who holds which key, and the forwarding routes.
 */
export const gatewayCapability: Plugin = {
  name: 'capability:gateway',
  async apply(ctx: Context, spec: GatewayCapabilitySpec) {
    const pool = spec.sql ? undefined : new pg.Pool({ connectionString: spec.url, max: 4 })
    // An idle connection that Postgres closes must not crash the server; the pool reconnects on the next query.
    pool?.on('error', error => console.warn(`[gateway] lost an idle Postgres connection: ${error.message}`))
    const sql = spec.sql ?? (pool ? poolClient(pool) : undefined)
    if (!sql) throw new TypeError('a gateway needs its database url')
    if (pool) ctx.fiber.effect(() => () => pool.end(), 'gateway/pool')
    await ctx.plugin(accountsPg, { sql, readOnly: true })
    await ctx.plugin(leasesPg, { sql, role: 'gateway', readOnly: true })
    await ctx.plugin(gateway, {
      tls: spec.tls,
      ...(spec.trustProxy !== undefined ? { trustProxy: spec.trustProxy } : {}),
      // A box's daemon goes where its box's key is held (v2 gateway §2.6).
      daemonKey: (principal: Principal) => boxKeyOfDaemon(sql, principal.device.id),
    })
  },
}

/** The database login gateways use unless told otherwise. */
export const GATEWAY_DB_ROLE = 'tnega_gateway'

/**
 * What a gateway may read, and nothing more (§2.1): who holds which key, the
 * nodes, the token columns of `device` and `account`, and a box's affinity
 * columns of `machine` (for routing a box's daemon). Never sessions, secrets,
 * password hashes or project data.
 */
export function gatewayGrants(role: string, withMachine: boolean): string[] {
  const id = quoteIdent(role)
  return [
    `grant select on lease, lease_node to ${id}`,
    `grant select (id, login, name, role, disabled_at, created_at) on account to ${id}`,
    `grant select (id, account_id, kind, name, last_seen, revoked_at, token_hash) on device to ${id}`,
    ...(withMachine ? [`grant select (id, account_id, workspace, scope, device_id, next_device_id) on machine to ${id}`] : []),
  ]
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(name)) throw new Error(`not a plain database role name: ${name}`)
  return `"${name}"`
}

/**
 * Make (or refresh) the gateway's read-only database login on the server's
 * database, run as the server's own login (`tnega server init --gateway`).
 * Creates the tables it reads first (the box table too, even before boxes are
 * turned on), so the grants have something to name.
 * Returns the gateway's connection URL: the server's with this login.
 */
export async function provisionGatewayRole(input: { url?: string; sql?: SqlClient; role?: string; password?: string }): Promise<{ url?: string; role: string }> {
  const role = input.role ?? GATEWAY_DB_ROLE
  const password = input.password ?? randomBytes(24).toString('hex')
  const pool = input.sql ? undefined : new pg.Pool({ connectionString: input.url, max: 1 })
  // An idle connection that Postgres closes must not crash the server; the pool reconnects on the next query.
  pool?.on('error', error => console.warn(`[gateway] lost an idle Postgres connection: ${error.message}`))
  const sql = input.sql ?? (pool ? poolClient(pool) : undefined)
  if (!sql) throw new TypeError('provisionGatewayRole needs a url or a sql client')
  try {
    await bootstrapLeaseTables(sql)
    await bootstrapAccountTables(sql)
    const { rows } = await sql.query(`select 1 from pg_roles where rolname = $1`, [role])
    // The password is hex we made, or the caller's; quote it as a literal either way.
    const literal = `'${password.replaceAll("'", "''")}'`
    await sql.query(`${rows.length ? 'alter' : 'create'} role ${quoteIdent(role)} with login password ${literal}`)
    // The box table too, whether or not boxes run yet: a gateway routes box daemons by it once they do.
    await bootstrapMachineTables(sql)
    // The tables may live in a schema of their own (`search_path` in the URL).
    const schema = await sql.query(`select current_schema() as name`)
    const schemaName: unknown = Reflect.get(schema.rows[0] ?? {}, 'name')
    if (typeof schemaName === 'string') await sql.query(`grant usage on schema "${schemaName.replaceAll('"', '""')}" to ${quoteIdent(role)}`)
    for (const statement of gatewayGrants(role, true)) await sql.query(statement)
  } finally {
    await pool?.end()
  }
  if (!input.url) return { role }
  const url = new URL(input.url)
  url.username = role
  url.password = password
  return { url: url.toString(), role }
}
