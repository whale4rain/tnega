import { createHash } from 'node:crypto'
import pg from 'pg'
import {
  formatMemoryFile,
  MAX_GLOBAL_MEMORY_CHARS,
  MAX_MEMORY_FILE_CHARS,
  MAX_MEMORY_FILES,
  MEMORY_CORE,
  MemoryError,
  memoryBodyOf,
  normalizeMemoryDescription,
  normalizeMemoryPath,
  parseMemoryFile,
  rejectMemorySecrets,
  type MemoryFileInfo,
  type MemoryFolder,
  type MemoryHistoryEntry,
  type MemoryWriteOptions,
} from '@tnega/memory'
import { field, millis, optionalText, poolClient, text, type SqlClient, type SqlQueryable } from './sql.js'

export { poolClient, type PgPoolLike, type SqlClient, type SqlQueryable } from './sql.js'

/** Changes kept per owner; past it the oldest go. */
export const MEMORY_CHANGES_KEPT = 600
/** Changes per file whose old contents are kept for restore. */
export const MEMORY_VERSIONS_KEPT = 20

const TABLES = [
  `create table if not exists memory_file (
    owner text not null, path text not null, body text not null,
    updated_at timestamptz not null,
    primary key (owner, path)
  )`,
  `create table if not exists memory_change (
    id bigserial primary key, owner text not null, path text not null,
    at timestamptz not null, author text not null, op text not null,
    before_hash text, after_hash text,
    previous text, previous_kept boolean not null default true,
    previous_missing boolean not null default false
  )`,
  `create index if not exists memory_change_owner on memory_change (owner, at desc)`,
]

export async function bootstrapMemoryTables(sql: SqlClient): Promise<void> {
  await sql.transaction(async tx => {
    await tx.query(`select pg_advisory_xact_lock(7104553571)`)
    for (const statement of TABLES) await tx.query(statement)
  })
}

/** An ISO time as `history` gives it; anything else names no change. */
function validTime(at: unknown): at is string {
  return typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(at) && Number.isFinite(Date.parse(at))
}

function hash(value: string | null): string | null {
  return value === null ? null : createHash('sha256').update(value).digest('hex').slice(0, 12)
}

function localDate(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

const OPS: ReadonlySet<string> = new Set(['create', 'write', 'edit', 'delete', 'restore'])

function opOf(value: string): MemoryHistoryEntry['op'] {
  switch (value) {
    case 'create': case 'write': case 'edit': case 'delete': case 'restore': return value
    default: throw new TypeError(`unknown memory change ${value}`)
  }
}

export interface PgMemoryOptions {
  /** Today's date for the `updated` stamp; a test seam. */
  today?: () => string
  /** The clock; a test seam. */
  now?: () => number
}

/**
 * One owner's memory folder in Postgres: rows of `memory_file`, one per file,
 * and `memory_change`, the history with the old contents for restore. The
 * owner is whatever key the composition picks, such as a server account; its
 * `MEMORY.md` row is the core.
 */
export function pgMemoryFolder(sql: SqlClient, owner: string, options: PgMemoryOptions = {}): MemoryFolder {
  if (!owner) throw new TypeError('a memory folder needs an owner')
  const today = options.today ?? localDate
  const now = options.now ?? Date.now

  const readRow = async (q: SqlQueryable, path: string): Promise<string | undefined> => {
    const { rows } = await q.query(`select body from memory_file where owner = $1 and path = $2`, [owner, path])
    return rows[0] === undefined ? undefined : text(rows[0], 'body')
  }

  /**
   * Run one change of a file: under a lock on (owner, path), read it, let
   * `next` decide the new text (`null` deletes, `undefined` leaves it), store
   * it and record the change.
   */
  const change = async (
    path: string,
    author: string,
    next: (before: string | undefined, q: SqlQueryable) => Promise<{ text: string | null; op: MemoryHistoryEntry['op'] } | undefined>,
  ): Promise<void> => {
    await sql.transaction(async q => {
      // One owner's changes go one at a time: the file cap, the change times
      // and the pruning all read across the owner's rows.
      await q.query(`select pg_advisory_xact_lock(hashtext($1))`, [`memory:${owner}`])
      const before = await readRow(q, path)
      const decided = await next(before, q)
      if (!decided) return
      const after = decided.text
      if ((before ?? null) === after) return
      const last = await q.query(`select max(at) as at from memory_change where owner = $1`, [owner])
      // Each change of an owner gets its own time: with the path it names the change.
      const lastRow = last.rows[0]
      const lastAt = lastRow !== undefined && field(lastRow, 'at') !== null ? millis(lastRow, 'at') : 0
      const at = new Date(Math.max(now(), lastAt + 1)).toISOString()
      if (after === null) await q.query(`delete from memory_file where owner = $1 and path = $2`, [owner, path])
      else {
        await q.query(
          `insert into memory_file (owner, path, body, updated_at) values ($1, $2, $3, $4::timestamptz)
           on conflict (owner, path) do update set body = excluded.body, updated_at = excluded.updated_at`,
          [owner, path, after, at],
        )
      }
      await q.query(
        `insert into memory_change (owner, path, at, author, op, before_hash, after_hash, previous, previous_missing)
         values ($1, $2, $3::timestamptz, $4, $5, $6, $7, $8, $9)`,
        [owner, path, at, author, decided.op, hash(before ?? null), hash(after), before ?? null, before === undefined],
      )
      // Old contents are kept for the newest versions of each file; the oldest changes go.
      await q.query(
        `update memory_change set previous = null, previous_kept = false
         where owner = $1 and path = $2 and previous_kept and id not in (
           select id from memory_change where owner = $1 and path = $2 order by at desc limit $3)`,
        [owner, path, MEMORY_VERSIONS_KEPT],
      )
      await q.query(
        `delete from memory_change where owner = $1 and id not in (
           select id from memory_change where owner = $1 order by at desc limit $2)`,
        [owner, MEMORY_CHANGES_KEPT],
      )
    })
  }

  const coreText = (content: string): string => {
    rejectMemorySecrets(content)
    const next = content.trim()
    if (next.length > MAX_GLOBAL_MEMORY_CHARS) {
      throw new MemoryError(`${MEMORY_CORE} is limited to ${MAX_GLOBAL_MEMORY_CHARS} characters; move detail into topic files`, 'MEMORY_FULL')
    }
    return next ? `${next}\n` : ''
  }

  const topicText = (topic: { description?: string; body: string }, unverified: boolean): string => {
    const description = normalizeMemoryDescription(topic.description)
    const body = memoryBodyOf(topic.body)
    if (!body.trim()) throw new MemoryError('memory content is empty; delete the file instead', 'MEMORY_INVALID')
    rejectMemorySecrets(`${description}\n${body}`)
    const result = formatMemoryFile({ description, body, updated: today(), ...(unverified ? { unverified: true } : {}) })
    if (result.length > MAX_MEMORY_FILE_CHARS) {
      throw new MemoryError(`a memory file is limited to ${MAX_MEMORY_FILE_CHARS} characters; split it`, 'MEMORY_FULL')
    }
    return result
  }

  const fileCount = async (q: SqlQueryable): Promise<number> => {
    const { rows } = await q.query(`select count(*)::int as n from memory_file where owner = $1 and path <> $2`, [owner, MEMORY_CORE])
    const n = rows[0] === undefined ? 0 : field(rows[0], 'n')
    return typeof n === 'number' ? n : Number(n)
  }

  const folder: MemoryFolder = {
    async list(): Promise<MemoryFileInfo[]> {
      const { rows } = await sql.query(`select path, body from memory_file where owner = $1 and path <> $2 order by path`, [owner, MEMORY_CORE])
      return rows.map(row => {
        const body = text(row, 'body')
        const topic = parseMemoryFile(body)
        return {
          path: text(row, 'path'),
          description: topic.description.replace(/\s+/g, ' ').trim(),
          size: body.length,
          ...(topic.updated ? { updated: topic.updated } : {}),
          ...(topic.unverified ? { unverified: true } : {}),
        }
      }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    },

    async readFile(path: string): Promise<string | undefined> {
      const normalized = normalizeMemoryPath(path)
      const body = await readRow(sql, normalized)
      // The core always exists, empty until written, as in a folder on disk.
      return body ?? (normalized === MEMORY_CORE ? '' : undefined)
    },

    async writeFile(path: string, topic: { description?: string; body: string }, write: MemoryWriteOptions): Promise<void> {
      const normalized = normalizeMemoryPath(path)
      if (typeof topic.body !== 'string') throw new MemoryError('memory content must be a string', 'MEMORY_INVALID')
      const after = normalized === MEMORY_CORE ? coreText(topic.body) : topicText(topic, write.unverified === true)
      await change(normalized, write.author, async (before, q) => {
        if (before === undefined && normalized !== MEMORY_CORE && await fileCount(q) >= MAX_MEMORY_FILES) {
          throw new MemoryError(`a memory folder holds at most ${MAX_MEMORY_FILES} files; merge or delete some`, 'MEMORY_FULL')
        }
        return { text: after, op: before === undefined ? 'create' : 'write' }
      })
    },

    async editFile(path: string, oldText: string, newText: string, write: MemoryWriteOptions): Promise<void> {
      const normalized = normalizeMemoryPath(path)
      if (typeof oldText !== 'string' || !oldText) throw new MemoryError('the text to replace is empty', 'MEMORY_INVALID')
      if (typeof newText !== 'string') throw new MemoryError('the replacement must be a string', 'MEMORY_INVALID')
      const replaceOnce = (value: string): string => {
        const count = value.split(oldText).length - 1
        if (count !== 1) throw new MemoryError(`the text to replace occurs ${count} times in ${normalized}; it must occur once`, 'MEMORY_INVALID')
        return value.replace(oldText, () => newText)
      }
      await change(normalized, write.author, async before => {
        if (normalized === MEMORY_CORE) return { text: coreText(replaceOnce(before ?? '')), op: 'edit' }
        if (before === undefined) throw new MemoryError(`${normalized} does not exist`, 'MEMORY_NOT_FOUND')
        const topic = parseMemoryFile(before)
        const unverified = write.unverified ?? topic.unverified === true
        return { text: topicText({ description: topic.description, body: replaceOnce(topic.body) }, unverified), op: 'edit' }
      })
    },

    async deleteFile(path: string, write: MemoryWriteOptions): Promise<void> {
      const normalized = normalizeMemoryPath(path)
      if (normalized === MEMORY_CORE) throw new MemoryError(`${MEMORY_CORE} cannot be deleted; write it empty instead`, 'MEMORY_INVALID')
      await change(normalized, write.author, async before => {
        if (before === undefined) throw new MemoryError(`${normalized} does not exist`, 'MEMORY_NOT_FOUND')
        return { text: null, op: 'delete' }
      })
    },

    async history(limit = 50, path?: string): Promise<MemoryHistoryEntry[]> {
      const normalized = path === undefined ? undefined : normalizeMemoryPath(path)
      const { rows } = await sql.query(
        `select path, at, author, op, before_hash, after_hash, previous_kept from memory_change
         where owner = $1 and ($2::text is null or path = $2) order by at desc limit $3`,
        [owner, normalized ?? null, Math.max(0, Math.min(limit, MEMORY_CHANGES_KEPT))],
      )
      return rows.flatMap(row => {
        const op = text(row, 'op')
        if (!OPS.has(op)) return []
        return [{
          at: new Date(millis(row, 'at')).toISOString(),
          by: text(row, 'author'),
          op: opOf(op),
          path: text(row, 'path'),
          before: optionalText(row, 'before_hash') ?? null,
          after: optionalText(row, 'after_hash') ?? null,
          restorable: field(row, 'previous_kept') === true,
        }]
      })
    },

    async previousVersion(path: string, at: string): Promise<string | null | undefined> {
      const normalized = normalizeMemoryPath(path)
      if (!validTime(at)) return undefined
      const { rows } = await sql.query(
        `select previous, previous_kept, previous_missing from memory_change
         where owner = $1 and path = $2 and at = $3::timestamptz order by id desc limit 1`,
        [owner, normalized, at],
      )
      const row = rows[0]
      if (row === undefined || field(row, 'previous_kept') !== true) return undefined
      if (field(row, 'previous_missing') === true) return null
      return optionalText(row, 'previous') ?? ''
    },

    async restore(path: string, at: string, write: MemoryWriteOptions): Promise<void> {
      const normalized = normalizeMemoryPath(path)
      const previous = await folder.previousVersion(normalized, at)
      if (previous === undefined) throw new MemoryError(`no restorable change of ${normalized} at ${at}`, 'MEMORY_NOT_FOUND')
      await change(normalized, write.author, async (before, q) => {
        if (previous !== null && before === undefined && normalized !== MEMORY_CORE && await fileCount(q) >= MAX_MEMORY_FILES) {
          throw new MemoryError(`a memory folder holds at most ${MAX_MEMORY_FILES} files; merge or delete some`, 'MEMORY_FULL')
        }
        return { text: previous, op: 'restore' }
      })
    },
  }
  return folder
}

export interface PgMemory {
  /** The memory folder of one owner, such as a server account. */
  folder(owner: string): MemoryFolder
  close(): Promise<void>
}

/**
 * Memory on Postgres: `openPgMemory({ url: process.env.DATABASE_URL })`. The
 * pool opens, and the tables are made, at the first query, so a host that
 * fails to start before using memory leaves nothing open. `close` ends a pool
 * it opened.
 */
export function openPgMemory(config: { url?: string; sql?: SqlClient; bootstrap?: boolean } & PgMemoryOptions): PgMemory {
  if (!config.sql && !config.url) throw new TypeError('memory-pg needs a url or a sql client')
  let pool: pg.Pool | undefined
  let ready: Promise<SqlClient> | undefined
  const open = (): Promise<SqlClient> => {
    ready ??= (async () => {
      let sql = config.sql
      if (!sql) {
        pool = new pg.Pool({ connectionString: config.url, max: 4 })
        pool.on('error', error => console.warn(`[memory-pg] lost an idle Postgres connection: ${error.message}`))
        sql = poolClient(pool)
      }
      if (config.bootstrap !== false) await bootstrapMemoryTables(sql)
      return sql
    })().catch(async error => {
      // A failed start leaves nothing open; the next query tries again.
      const opened = pool
      pool = undefined
      ready = undefined
      await opened?.end().catch(() => undefined)
      throw error
    })
    return ready
  }
  const lazy: SqlClient = {
    query: async (text, params) => (await open()).query(text, params),
    transaction: async work => (await open()).transaction(work),
  }
  return {
    folder: owner => pgMemoryFolder(lazy, owner, config),
    close: async () => {
      const opened = pool
      pool = undefined
      ready = undefined
      await opened?.end()
    },
  }
}

export const name = '@tnega/memory-pg'
