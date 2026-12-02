/** The little of a Postgres client the store uses; `pg` (through {@link poolClient}) and PGlite both fit. */
export interface SqlQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>
}

export interface SqlClient extends SqlQueryable {
  transaction<T>(work: (tx: SqlQueryable) => Promise<T>): Promise<T>
}

export interface PgPoolLike {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>
  connect(): Promise<{
    query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>
    release(error?: Error | boolean): void
  }>
}

export function poolClient(pool: PgPoolLike): SqlClient {
  return {
    query: (text, params) => pool.query(text, params),
    async transaction<T>(work: (tx: SqlQueryable) => Promise<T>): Promise<T> {
      const connection = await pool.connect()
      let broken = false
      try {
        await connection.query('begin')
        const result = await work({ query: (text, params) => connection.query(text, params) })
        await connection.query('commit')
        return result
      } catch (error) {
        try {
          await connection.query('rollback')
        } catch {
          broken = true
        }
        throw error
      } finally {
        connection.release(broken)
      }
    },
  }
}

export function column(row: unknown, name: string): unknown {
  if (typeof row !== 'object' || row === null || !(name in row)) throw new TypeError(`row has no column ${name}`)
  return Reflect.get(row, name)
}

/** A `jsonb` column as a plain object (PGlite and `pg` parse it; a string is parsed here). */
export function json(row: unknown, name: string): Record<string, unknown> {
  const value = column(row, name)
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError(`column ${name} is not a JSON object`)
  return Object.fromEntries(Object.entries(parsed))
}

export function textColumn(row: unknown, name: string): string {
  const value = column(row, name)
  if (typeof value !== 'string') throw new TypeError(`column ${name} is not text`)
  return value
}

export function millis(row: unknown, name: string): number {
  const value = column(row, name)
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string') return new Date(value).getTime()
  throw new TypeError(`column ${name} is not a time`)
}

/** The Postgres error code of a failed query, if it has one. */
export function sqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : undefined
}
