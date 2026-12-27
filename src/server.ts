import { buildApp } from './app.js'
import { loadConfig } from './config.js'
import { migrate } from './db/migrate.js'

const config = loadConfig()
const { app } = await buildApp(config)

if (process.env.MIGRATE_ON_START === '1') {
  await migrate(config.DATABASE_URL, (m) => app.log.info(m), config.DB_SSL)
}

let closing = false
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    if (closing) return
    closing = true
    app.log.info({ sig }, 'shutting down')
    // Stop accepting new requests, let in-flight ones finish (Cloud Run gives ~10s).
    const t = setTimeout(() => process.exit(1), 9_000)
    await app.close().catch(() => {})
    clearTimeout(t)
    process.exit(0)
  })
}
process.on('unhandledRejection', (e) => app.log.error({ err: e }, 'unhandled rejection'))

await app.listen({ host: config.HOST, port: config.PORT })
app.log.info({ ai: !!config.GEMINI_API_KEY, model: config.GEMINI_MODEL, jobsProvider: !!(config.ADZUNA_APP_ID && config.ADZUNA_APP_KEY) }, 'human-first-backend ready')
