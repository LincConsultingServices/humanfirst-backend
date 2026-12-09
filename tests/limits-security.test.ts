// Rate limits, quotas, concurrency, and basic HTTP security.
import { describe, expect, it } from 'vitest'
import { client, FIVE_US, mint, resetDb, testApp } from './helpers/setup.js'

describe('rate limits and quotas', () => {
  it('limits requests per user per minute (429 + Retry-After)', async () => {
    const t = await testApp({ RATE_LIMIT_USER_PER_MIN: '3' })
    try {
      await resetDb(t.db)
      const c = client(t, 'u_rl')
      const codes = []
      for (let i = 0; i < 5; i++) codes.push((await c.get('/api/v1/usage/summary')).statusCode)
      expect(codes).toEqual([200, 200, 200, 429, 429])
      const r = await c.get('/api/v1/usage/summary')
      expect(r.headers['retry-after']).toBeTruthy()
      expect(r.json().error.code).toBe('RATE_LIMITED')
      // another user is not affected
      expect((await client(t, 'u_other').get('/api/v1/usage/summary')).statusCode).toBe(200)
    } finally {
      await t.close()
    }
  })

  it('limits requests per connecting IP before auth', async () => {
    const t = await testApp({ RATE_LIMIT_EDGE_PER_MIN: '4' })
    try {
      const codes = []
      for (let i = 0; i < 6; i++) codes.push((await t.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode)
      expect(codes.filter((c) => c === 429)).toHaveLength(2)
    } finally {
      await t.close()
    }
  })

  it('limits requests per end-user IP (signed cip claim) across accounts', async () => {
    const t = await testApp({ RATE_LIMIT_IP_PER_MIN: '3' })
    try {
      const codes = []
      for (let i = 0; i < 5; i++) {
        const tok = await mint(`u_ip_${i}`, { cip: '203.0.113.7' })
        codes.push((await t.app.inject({ method: 'GET', url: '/api/v1/usage/summary', headers: { authorization: `Bearer ${tok}` } })).statusCode)
      }
      expect(codes).toEqual([200, 200, 200, 429, 429])
      const other = await mint('u_ip_x', { cip: '198.51.100.1' })
      expect((await t.app.inject({ method: 'GET', url: '/api/v1/usage/summary', headers: { authorization: `Bearer ${other}` } })).statusCode).toBe(200)
    } finally {
      await t.close()
    }
  })

  it('enforces the per-user daily AI request limit', async () => {
    const t = await testApp({ QUOTA_DAILY_REQUESTS: '1' })
    try {
      await resetDb(t.db)
      const c = client(t, 'u_quota')
      expect((await c.post('/api/v1/five-us/analyze', FIVE_US)).statusCode).toBe(201)
      // reusing a stored result is free
      expect((await c.post('/api/v1/five-us/analyze', FIVE_US)).statusCode).toBe(200)
      const r = await c.post('/api/v1/five-us/analyze', { ...FIVE_US, love: 'Something different that I love doing' })
      expect(r.statusCode).toBe(429)
      expect(r.json().error.code).toBe('QUOTA_EXCEEDED')
    } finally {
      await t.close()
    }
  })

  it('enforces the daily token budget', async () => {
    const t = await testApp({ QUOTA_DAILY_TOKENS: '1000' })
    try {
      await resetDb(t.db)
      const r = await client(t, 'u_tok').post('/api/v1/five-us/analyze', FIVE_US)
      expect(r.statusCode).toBe(429) // estimate (input + 2x output cap) exceeds a 1000-token budget
      expect(t.gemini.calls).toHaveLength(0)
    } finally {
      await t.close()
    }
  })

  it('caps concurrent AI calls per instance (503 AI_BUSY when the queue wait expires)', async () => {
    const t = await testApp({ AI_INSTANCE_CONCURRENCY: '1', AI_QUEUE_WAIT_MS: '50' })
    try {
      await resetDb(t.db)
      t.gemini.setDelay(400)
      const [a, b] = await Promise.all([
        client(t, 'u_c1').post('/api/v1/five-us/analyze', FIVE_US),
        client(t, 'u_c2').post('/api/v1/five-us/analyze', FIVE_US),
      ])
      expect([a.statusCode, b.statusCode].sort()).toEqual([201, 503])
    } finally {
      await t.close()
    }
  })
})

describe('HTTP security', () => {
  it('sets secure headers and a request id', async () => {
    const t = await testApp()
    try {
      const r = await t.app.inject({ method: 'GET', url: '/api/v1/health', headers: { 'x-request-id': 'req-12345678' } })
      expect(r.headers['x-request-id']).toBe('req-12345678')
      expect(r.headers['strict-transport-security']).toContain('max-age=')
      expect(r.headers['x-content-type-options']).toBe('nosniff')
      expect(r.headers['content-security-policy']).toContain("default-src 'none'")
      expect(r.headers['x-powered-by']).toBeUndefined()
      // unsafe request ids are replaced
      const bad = await t.app.inject({ method: 'GET', url: '/api/v1/health', headers: { 'x-request-id': '<script>' } })
      expect(bad.headers['x-request-id']).not.toBe('<script>')
    } finally {
      await t.close()
    }
  })

  it('allows only listed CORS origins', async () => {
    const t = await testApp()
    try {
      const ok = await t.app.inject({ method: 'OPTIONS', url: '/api/v1/reports', headers: { origin: 'https://humanfirstbykk.com', 'access-control-request-method': 'GET' } })
      expect(ok.headers['access-control-allow-origin']).toBe('https://humanfirstbykk.com')
      const evil = await t.app.inject({ method: 'OPTIONS', url: '/api/v1/reports', headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' } })
      expect(evil.headers['access-control-allow-origin']).toBeUndefined()
    } finally {
      await t.close()
    }
  })

  it('rejects oversized and non-JSON bodies', async () => {
    const t = await testApp({ BODY_LIMIT_BYTES: '2048' })
    try {
      const auth = { authorization: `Bearer ${await mint('u_body')}` }
      const big = await t.app.inject({ method: 'POST', url: '/api/v1/five-us/analyze', payload: { love: 'x'.repeat(5000) }, headers: auth })
      expect(big.statusCode).toBe(413)
      const text = await t.app.inject({ method: 'POST', url: '/api/v1/five-us/analyze', payload: 'love=hi', headers: { ...auth, authorization: `Bearer ${await mint('u_body')}`, 'content-type': 'text/plain' } })
      expect([400, 415]).toContain(text.statusCode)
      const broken = await t.app.inject({ method: 'POST', url: '/api/v1/five-us/analyze', payload: '{"love":', headers: { authorization: `Bearer ${await mint('u_body')}`, 'content-type': 'application/json' } })
      expect(broken.statusCode).toBe(400)
    } finally {
      await t.close()
    }
  })

  it('treats injection-style ids as invalid input, never as SQL', async () => {
    const t = await testApp()
    try {
      const c = client(t, 'u_sqli')
      for (const id of ["1' OR '1'='1", '00000000-0000-0000-0000-000000000000; DROP TABLE portfolios']) {
        const r = await c.get(`/api/v1/portfolio/${encodeURIComponent(id)}`)
        expect(r.statusCode).toBe(400)
      }
      expect((await c.get('/api/v1/portfolio/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404)
      expect((await t.db.query("SELECT to_regclass('public.portfolios') AS t")).rows[0].t).toBe('portfolios')
    } finally {
      await t.close()
    }
  })

  it('protects /metrics with a token and hides internals in errors', async () => {
    const t = await testApp()
    try {
      expect((await t.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401)
      const m = await t.app.inject({ method: 'GET', url: '/metrics', headers: { authorization: 'Bearer metrics-token-1234567890' } })
      expect(m.statusCode).toBe(200)
      expect(m.body).toContain('hfb_ai_calls_total')
      const nf = await t.app.inject({ method: 'GET', url: '/nope' })
      expect(nf.statusCode).toBe(404)
      expect(nf.json().error.requestId).toBeTruthy()
    } finally {
      await t.close()
    }
  })

  it('deep health checks the database and Redis', async () => {
    const t = await testApp()
    try {
      const r = await t.app.inject({ method: 'GET', url: '/api/v1/health?deep=1' })
      expect(r.statusCode).toBe(200)
      expect(r.json().data.checks).toEqual({ database: 'ok', redis: 'ok' })
    } finally {
      await t.close()
    }
  })
})
