import { exportSPKI, generateKeyPair, SignJWT } from 'jose'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { inject } from 'vitest'
import { buildApp, type BuildOverrides } from '../../src/app.js'
import { loadConfig, type Config } from '../../src/config.js'
import { createRedis } from '../../src/lib/redis.js'
import { startGeminiMock } from './geminiMock.js'

export const FIVE_US = {
  love: 'Teaching kids to read after school at the library',
  help: 'Neighbours ask me to fix their resumes and fill forms',
  learned: 'Self-taught spreadsheets and bookkeeping for my family shop',
  survived: 'Moved countries at fifteen and learned English from scratch',
  walked: 'Grew up between Lagos and Houston, worked night shifts in a warehouse',
}

const keys = await generateKeyPair('EdDSA', { extractable: true })
export const PUBLIC_KEY_PEM = await exportSPKI(keys.publicKey)

export async function mint(sub: string, opts: { aud?: string; iss?: string; expS?: number; email?: string; jti?: string; key?: CryptoKey; cip?: string; bud?: string; tier?: 'guest' | 'member' } = {}) {
  return new SignJWT({ email: opts.email ?? `${sub}@example.com`, ...(opts.cip ? { cip: opts.cip } : {}), ...(opts.bud ? { bud: opts.bud } : {}), ...(opts.tier ? { tier: opts.tier } : {}) })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setSubject(sub)
    .setIssuer(opts.iss ?? 'humanfirst-web')
    .setAudience(opts.aud ?? 'human-first-backend')
    .setIssuedAt()
    .setJti(opts.jti ?? randomUUID())
    .setExpirationTime(Math.floor(Date.now() / 1000) + (opts.expS ?? 60))
    .sign(opts.key ?? keys.privateKey)
}

export async function testApp(env: Partial<Record<keyof Config, string>> = {}, overrides: BuildOverrides = {}) {
  const gemini = await startGeminiMock()
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: 'memory://',
    AUTH_ASSERTION_PUBLIC_KEY: PUBLIC_KEY_PEM,
    CORS_ORIGINS: 'https://humanfirstbykk.com',
    GEMINI_API_KEY: 'test-key-not-real',
    GEMINI_BASE_URL: gemini.url,
    GEMINI_RETRY_BASE_MS: '10',
    GEMINI_RETRY_MAX_MS: '50',
    GEMINI_TIMEOUT_MS: '2000',
    GEMINI_RESEARCH_TIMEOUT_MS: '2000',
    ADMIN_API_TOKEN: 'admin-token-for-tests-0123456789abcdef',
    METRICS_TOKEN: 'metrics-token-1234567890',
    ...env,
  } as NodeJS.ProcessEnv)
  const db = new pg.Pool({ connectionString: config.DATABASE_URL, max: 5 })
  const redis = await createRedis('memory://')
  await redis.flushall()
  const { app, deps } = await buildApp(config, { db, redis, jobs: null, logger: false, ...overrides })
  await app.ready()
  return {
    app,
    deps,
    gemini,
    db,
    redis,
    async close() {
      await app.close()
      await gemini.close()
      await db.end()
    },
  }
}

export async function resetDb(db: pg.Pool) {
  await db.query('TRUNCATE user_profiles, ai_usage_logs, audit_logs, web_documents, web_events RESTART IDENTITY CASCADE')
}

export type TestApp = Awaited<ReturnType<typeof testApp>>

/** POST/GET with a fresh assertion for `user` each call. */
export function client(t: TestApp, user: string, claims: Parameters<typeof mint>[1] = {}) {
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    t.app.inject({ method, url, payload: payload as never, headers: { authorization: `Bearer ${await mint(user, claims)}`, ...headers } })
  return {
    get: (url: string, headers?: Record<string, string>) => call('GET', url, undefined, headers),
    post: (url: string, body: unknown = {}, headers?: Record<string, string>) => call('POST', url, body, headers),
    put: (url: string, body: unknown = {}) => call('PUT', url, body),
    del: (url: string) => call('DELETE', url),
  }
}

/** Runs the workflow up to the given stage and returns the ids. */
export async function runWorkflow(t: TestApp, user: string, upTo: 'advantage' | 'business' | 'selection' | 'portfolio' | 'validation' = 'validation') {
  const c = client(t, user)
  const five = (await c.post('/api/v1/five-us/analyze', FIVE_US)).json()
  const adv = (await c.post('/api/v1/advantage/generate', { followUpAnswers: ['I tutor six kids every week'] })).json()
  if (upTo === 'advantage') return { five, adv }
  const biz = (await c.post('/api/v1/business/discover', { location: { city: 'Houston', region: 'TX', country: 'US' } })).json()
  if (upTo === 'business') return { five, adv, biz }
  const sel = (await c.post('/api/v1/opportunities/select', { kind: 'business', opportunityId: biz.data.opportunities[0].id })).json()
  if (upTo === 'selection') return { five, adv, biz, sel }
  const port = (await c.post('/api/v1/portfolio/generate', { selectionId: sel.data.id })).json()
  if (upTo === 'portfolio') return { five, adv, biz, sel, port }
  const val = (await c.post('/api/v1/validation/run', { selectionId: sel.data.id })).json()
  return { five, adv, biz, sel, port, val }
}
