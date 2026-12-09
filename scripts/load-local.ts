// Load test: N virtual users run requests in a closed loop for a fixed duration and we
// report avg / p95 / p99 latency, error rate, status codes, provider 429s and tokens.
//
// Local mode (default): starts the backend in-process against DATABASE_URL, in-memory Redis
// and the Gemini MOCK (configurable latency), so it measures THIS service, not Gemini.
//   DATABASE_URL=postgres://… npx tsx scripts/load-local.ts --levels 50,250,500,1000 --duration 20
//
// Remote mode: --target https://staging-api… --key path/to/assertion-private.pem
//   (uses a staging deployment; with a real GEMINI_API_KEY there it spends real tokens: keep
//   --scenario read unless you mean to measure Gemini.)
import { importPKCS8, SignJWT, exportPKCS8, generateKeyPair, exportSPKI } from 'jose'
import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { Agent, request } from 'undici'

const arg = (name: string, def: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : def
}
const levels = arg('levels', '50,250,500,1000').split(',').map(Number)
const durationS = Number(arg('duration', '20'))
const scenario = arg('scenario', 'mixed') as 'mixed' | 'ai' | 'read'
const target = arg('target', '')
const mockDelay = Number(arg('mock-delay', '1500'))
const out = arg('out', '')

let base = target
let key: CryptoKey
let shutdown = async () => {}
let mockCalls = () => 0

if (!target) {
  const { buildApp } = await import('../src/app.js')
  const { loadConfig } = await import('../src/config.js')
  const { startGeminiMock } = await import('../tests/helpers/geminiMock.js')
  const { migrate } = await import('../src/db/migrate.js')
  const pair = await generateKeyPair('EdDSA', { extractable: true })
  key = await importPKCS8(await exportPKCS8(pair.privateKey), 'EdDSA')
  const mock = await startGeminiMock({ delayMs: mockDelay })
  mockCalls = () => mock.calls.length
  const dbUrl = process.env.DATABASE_URL
  if (!dbUrl) throw new Error('DATABASE_URL is required for local mode')
  await migrate(dbUrl)
  const config = loadConfig({
    ...process.env,
    NODE_ENV: 'development',
    LOG_LEVEL: 'error',
    DATABASE_URL: dbUrl,
    REDIS_URL: process.env.REDIS_URL ?? 'memory://',
    AUTH_ASSERTION_PUBLIC_KEY: await exportSPKI(pair.publicKey),
    GEMINI_API_KEY: 'mock-key',
    GEMINI_BASE_URL: mock.url,
    DB_POOL_MAX: process.env.DB_POOL_MAX ?? '20',
    // A single load-generator IP would otherwise hit the per-IP limits immediately.
    RATE_LIMIT_EDGE_PER_MIN: '10000000',
    RATE_LIMIT_IP_PER_MIN: '10000000',
  })
  const { app } = await buildApp(config, { logger: false })
  await app.listen({ host: '127.0.0.1', port: 0, backlog: 4096 })
  const addr = app.server.address() as { port: number }
  base = `http://127.0.0.1:${addr.port}`
  shutdown = async () => {
    await app.close()
    await mock.close()
  }
} else {
  key = await importPKCS8(readFileSync(arg('key', '.keys/assertion-private.pem'), 'utf8'), 'EdDSA')
}

const runId = Date.now().toString(36)
const mint = (sub: string) =>
  new SignJWT({}).setProtectedHeader({ alg: 'EdDSA' }).setSubject(sub).setIssuer('humanfirst-web').setAudience('human-first-backend').setIssuedAt().setJti(randomUUID()).setExpirationTime('60s').sign(key)

const FIVE = (vu: number, i: number) => ({
  love: `Teaching kids to read (load ${runId} vu ${vu} iter ${i})`,
  help: 'Neighbours ask me to fix their resumes and fill forms',
  learned: 'Self-taught spreadsheets and bookkeeping for my family shop',
  survived: 'Moved countries at fifteen and learned English from scratch',
  walked: 'Grew up between Lagos and Houston, worked night shifts in a warehouse',
})

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0)

async function level(vus: number) {
  const agent = new Agent({ connections: vus + 10, pipelining: 1, keepAliveTimeout: 30_000 })
  const lat: number[] = []
  const codes = new Map<string, number>()
  const errors = new Map<string, number>()

  // Warm-up for read scenarios: each VU has a stored Five U's result to re-read.
  if (scenario !== 'ai') {
    // Warm up in batches of 50 so set-up does not count towards the measured run.
    for (let start = 0; start < vus; start += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, vus - start) }, async (_, k) => {
          const vu = start + k
          try {
            const r = await request(`${base}/api/v1/five-us/analyze`, { method: 'POST', dispatcher: agent, headers: { authorization: `Bearer ${await mint(`load_${runId}_${vus}_${vu}`)}`, 'content-type': 'application/json' }, body: JSON.stringify(FIVE(vu, 0)) })
            await r.body.dump()
          } catch {
            /* counted in the measured phase if it keeps failing */
          }
        }),
      )
    }
  }
  const tokensBefore = await tokensUsed()
  const calls0 = mockCalls()
  const end = Date.now() + durationS * 1000

  await Promise.all(
    Array.from({ length: vus }, async (_, vu) => {
      let i = 0
      while (Date.now() < end) {
        i++
        const user = `load_${runId}_${vus}_${vu}`
        // mixed: 20% new AI generations, 80% reads (stored result reuse / usage / reports)
        const kind = scenario === 'ai' ? 'ai' : scenario === 'read' ? 'read' : Math.random() < 0.2 ? 'ai' : 'read'
        const t0 = performance.now()
        try {
          const auth = { authorization: `Bearer ${await mint(user)}`, 'content-type': 'application/json' }
          const res =
            kind === 'ai'
              ? await request(`${base}/api/v1/five-us/analyze`, { method: 'POST', dispatcher: agent, headers: auth, body: JSON.stringify(FIVE(vu, i)) })
              : i % 3 === 0
                ? await request(`${base}/api/v1/usage/summary`, { method: 'GET', dispatcher: agent, headers: auth })
                : i % 3 === 1
                  ? await request(`${base}/api/v1/reports?limit=10`, { method: 'GET', dispatcher: agent, headers: auth })
                  : await request(`${base}/api/v1/five-us/analyze`, { method: 'POST', dispatcher: agent, headers: auth, body: JSON.stringify(FIVE(vu, 0)) })
          const text = await res.body.text()
          lat.push(performance.now() - t0)
          const key = `${kind}:${res.statusCode}`
          codes.set(key, (codes.get(key) ?? 0) + 1)
          if (res.statusCode >= 400) {
            const code = (() => { try { return JSON.parse(text).error.code } catch { return 'unknown' } })()
            errors.set(code, (errors.get(code) ?? 0) + 1)
          }
        } catch (e) {
          lat.push(performance.now() - t0)
          const name = e instanceof Error ? e.name : 'error'
          errors.set(name, (errors.get(name) ?? 0) + 1)
          codes.set(`${kind}:network`, (codes.get(`${kind}:network`) ?? 0) + 1)
        }
      }
    }),
  )
  await agent.close()
  const sorted = [...lat].sort((a, b) => a - b)
  const total = sorted.length
  const failed = [...codes.entries()].filter(([k]) => !/:(200|201)$/.test(k)).reduce((a, [, n]) => a + n, 0)
  return {
    virtualUsers: vus,
    durationS,
    scenario,
    requests: total,
    rps: +(total / durationS).toFixed(1),
    avgMs: +(sorted.reduce((a, n) => a + n, 0) / Math.max(1, total)).toFixed(1),
    p50Ms: +pct(sorted, 50).toFixed(1),
    p95Ms: +pct(sorted, 95).toFixed(1),
    p99Ms: +pct(sorted, 99).toFixed(1),
    errorRate: +(failed / Math.max(1, total)).toFixed(4),
    statusCounts: Object.fromEntries(codes),
    errorCodes: Object.fromEntries(errors),
    geminiCalls: target ? null : mockCalls() - calls0,
    providerRateLimited429: target ? null : 0,
    tokensRecorded: (await tokensUsed()) - tokensBefore,
  }
}

async function tokensUsed(): Promise<number> {
  if (target || !process.env.DATABASE_URL) return 0
  const pg = (await import('pg')).default
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await c.connect()
  const r = await c.query('SELECT COALESCE(sum(total_tokens),0)::bigint AS t FROM ai_usage_logs')
  await c.end()
  return Number(r.rows[0].t)
}

const results = []
for (const vus of levels) {
  process.stdout.write(`level ${vus} VUs… `)
  const r = await level(vus)
  results.push(r)
  console.log(JSON.stringify(r))
}
await shutdown()
if (out) writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), mode: target ? 'remote' : 'local-mock', mockDelayMs: target ? null : mockDelay, results }, null, 2))
process.exit(0)
