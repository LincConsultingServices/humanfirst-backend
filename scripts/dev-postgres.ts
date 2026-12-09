// Local development/test Postgres without Docker (embedded binaries from npm).
//   npx tsx scripts/dev-postgres.ts            → runs until Ctrl+C on port 55432
// Then: DATABASE_URL / TEST_DATABASE_URL = postgres://postgres:postgres@127.0.0.1:55432/hfb
import EmbeddedPostgres from 'embedded-postgres'
import { existsSync } from 'node:fs'
import path from 'node:path'
import pg from 'pg'

const port = Number(process.env.DEV_PG_PORT ?? 55432)
const dir = path.resolve(process.env.DEV_PG_DIR ?? '.pgdev')
const db = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'postgres', port, persistent: true, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} })
if (!existsSync(path.join(dir, 'PG_VERSION'))) await db.initialise()
await db.start()
for (const name of ['hfb', 'hfb_test']) {
  const c = new pg.Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${port}/postgres` })
  await c.connect()
  const exists = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])
  if (!exists.rowCount) await c.query(`CREATE DATABASE ${name}`)
  await c.end()
}
console.log(`Postgres ready on 127.0.0.1:${port} (databases: hfb, hfb_test). Ctrl+C to stop.`)
const stop = async () => {
  await db.stop().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
