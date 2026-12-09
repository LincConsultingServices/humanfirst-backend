import pg from 'pg'
import type { Config } from '../config.js'

export type Db = pg.Pool
export type Queryable = pg.Pool | pg.PoolClient

export function createPool(config: Pick<Config, 'DATABASE_URL' | 'DB_POOL_MAX' | 'DB_STATEMENT_TIMEOUT_MS' | 'DB_SSL'>): Db {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: config.DB_STATEMENT_TIMEOUT_MS,
    query_timeout: config.DB_STATEMENT_TIMEOUT_MS + 1_000,
    application_name: 'human-first-backend',
    ssl: config.DB_SSL ? { rejectUnauthorized: true } : undefined,
  })
  // An idle client error must not crash the process; the pool replaces the client.
  pool.on('error', () => {})
  return pool
}

/** Run fn inside a transaction; rolls back on any error. */
export async function tx<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect()
  try {
    await c.query('BEGIN')
    const out = await fn(c)
    await c.query('COMMIT')
    return out
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}

export async function one<T extends pg.QueryResultRow>(q: Queryable, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await q.query<T>(sql, params)
  return r.rows[0] ?? null
}

export async function many<T extends pg.QueryResultRow>(q: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await q.query<T>(sql, params)).rows
}
