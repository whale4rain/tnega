import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Context } from '@tnega/core'
import { accountsPg, bootstrapAccountTables, type SqlClient } from '@tnega/accounts-pg'
import { bootstrapSchema } from '@tnega/session-store-pg'
import { bootstrapSecretTables } from '@tnega/secrets-pg'
import { leaseKeys } from '@tnega/leases'
import { boxKeyOfDaemon } from '@tnega/machine-pool'
import { GATEWAY_DB_ROLE, provisionGatewayRole } from '../src/index.js'

/** v2 gateway design §2.9: a stolen gateway can read neither Sessions nor sealed secrets, and change nothing. */

let db: PGlite
const sql: SqlClient = {
  query: (text, params) => db.query(text, params),
  transaction: work => db.transaction(tx => work({ query: (text, params) => tx.query(text, params) })),
}
let token: string

beforeAll(async () => {
  db = new PGlite()
  await bootstrapAccountTables(sql)
  await bootstrapSchema(sql)
  await bootstrapSecretTables(sql, '00000000-0000-0000-0000-000000000000')
  const ctx = new Context()
  await ctx.plugin(accountsPg, { sql })
  const accounts = ctx.get('accounts')
  await accounts.createAccount({ login: 'owner', role: 'owner', password: 'correct horse battery' })
  token = (await accounts.signIn('owner', 'correct horse battery', { name: 'test' })).token
  await ctx.fiber.dispose()
  // Run twice: a second init refreshes the grants and keeps working.
  await provisionGatewayRole({ sql, password: 'pw' })
  await provisionGatewayRole({ sql, password: 'pw' })
  await db.exec(`set role ${GATEWAY_DB_ROLE}`)
})
afterAll(async () => {
  await db.close()
})

it('lets the gateway\'s login check a token and read who holds what', async () => {
  const ctx = new Context()
  await ctx.plugin(accountsPg, { sql, readOnly: true })
  expect((await ctx.get('accounts').authenticate(token))?.account.login).toBe('owner')
  await ctx.fiber.dispose()
  expect((await db.query('select count(*)::int as n from lease')).rows).toEqual([{ n: 0 }])
  expect((await db.query('select count(*)::int as n from lease_node')).rows).toEqual([{ n: 0 }])
})

it('keeps Sessions, secrets and password hashes from the gateway\'s login', async () => {
  for (const query of ['select * from session_event', 'select * from session', 'select * from secret', 'select password_hash from account', 'select * from auth_code']) {
    await expect(db.query(query), query).rejects.toThrow(/permission denied/u)
  }
})

it('lets the gateway\'s login change nothing', async () => {
  await expect(db.query(`update device set last_seen = now()`)).rejects.toThrow(/permission denied/u)
  await expect(db.query(`insert into lease (key, node_id, epoch, until) values ('k', 'gw', 1, now())`)).rejects.toThrow(/permission denied/u)
  await expect(db.query(`delete from lease_node`)).rejects.toThrow(/permission denied/u)
})

it('lets the gateway\'s login find a box daemon\'s key even when boxes came after init --gateway', async () => {
  // Provisioned on a database with no boxes yet (above); a node turns boxes on and starts one.
  await db.exec('reset role')
  const device = '11111111-1111-4111-8111-111111111111'
  const account = '22222222-2222-4222-8222-222222222222'
  await db.query(`insert into machine (id, account_id, workspace, provider, next_device_id) values (gen_random_uuid(), $1::uuid, '/srv/mia', 'gvisor', $2::uuid)`, [account, device])
  await db.exec(`set role ${GATEWAY_DB_ROLE}`)
  expect(await boxKeyOfDaemon(sql, device)).toBe(leaseKeys.box(account, '/srv/mia'))
  await expect(db.query('select egress_hash from machine')).rejects.toThrow(/permission denied/u)
})
