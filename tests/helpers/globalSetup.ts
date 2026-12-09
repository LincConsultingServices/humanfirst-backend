// Starts one embedded PostgreSQL for the whole test run and applies migrations.
// Set TEST_DATABASE_URL to use an existing Postgres instead (CI service container).
import EmbeddedPostgres from 'embedded-postgres'
import path from 'node:path'
import { rmSync } from 'node:fs'
import type { TestProject } from 'vitest/node'
import { migrate } from '../../src/db/migrate.js'

let pg: EmbeddedPostgres | null = null

export default async function setup(project: TestProject) {
  let url = process.env.TEST_DATABASE_URL
  if (!url) {
    const dir = path.resolve('.pgtest')
    rmSync(dir, { recursive: true, force: true })
    const port = 54_330 + Math.floor(Math.random() * 500)
    pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'postgres', port, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} })
    await pg.initialise()
    await pg.start()
    await pg.createDatabase('hfb_test')
    url = `postgres://postgres:postgres@127.0.0.1:${port}/hfb_test`
  }
  await migrate(url)
  project.provide('databaseUrl', url)
  return async () => {
    if (pg) await pg.stop()
  }
}

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string
  }
}
