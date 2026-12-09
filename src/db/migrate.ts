// Applies migrations/*.sql in name order, each in its own transaction, exactly once.
// A Postgres advisory lock makes concurrent runs (several instances starting) safe.
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const LOCK_ID = 727_272_001

export function migrationsDir() {
  // Works from src/db (tsx) and dist/src/db (compiled).
  const here = path.dirname(fileURLToPath(import.meta.url))
  const up = here.includes(`${path.sep}dist${path.sep}`) ? '../../..' : '../..'
  return path.resolve(here, up, 'migrations')
}

export async function migrate(connectionString: string, log: (msg: string) => void = () => {}, ssl = false) {
  const client = new pg.Client({ connectionString, ssl: ssl ? { rejectUnauthorized: true } : undefined })
  await client.connect()
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID])
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`)
    const done = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name))
    const dir = migrationsDir()
    const files = (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort()
    for (const f of files) {
      if (done.has(f)) continue
      const sql = await readFile(path.join(dir, f), 'utf8')
      await client.query('BEGIN')
      try {
        await client.query(sql)
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f])
        await client.query('COMMIT')
        log(`applied ${f}`)
      } catch (e) {
        await client.query('ROLLBACK')
        throw new Error(`Migration ${f} failed: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {})
    await client.end()
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error('DATABASE_URL is required')
    process.exit(1)
  }
  const ssl = ['1', 'true', 'yes'].includes((process.env.DB_SSL ?? '').toLowerCase())
  migrate(url, (m) => console.log(m), ssl)
    .then(() => console.log('migrations up to date'))
    .catch((e) => {
      console.error(e instanceof Error ? e.message : e)
      process.exit(1)
    })
}
