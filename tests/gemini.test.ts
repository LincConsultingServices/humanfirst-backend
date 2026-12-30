// Gemini failure handling: retries, no-retry cases, timeouts, invalid output, safety blocks,
// guard-triggered repair, usage logging and quota release.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { client, FIVE_US, resetDb, runWorkflow, testApp, type TestApp } from './helpers/setup.js'

let t: TestApp
beforeAll(async () => {
  t = await testApp({ GEMINI_MAX_RETRIES: '2', GEMINI_TIMEOUT_MS: '500', GEMINI_BACKUP_MODEL: 'backup-model', GEMINI_FAST_MODEL: 'fast-model', GEMINI_DEEP_MODEL: 'deep-model' })
})
afterAll(async () => t.close())
beforeEach(async () => {
  await resetDb(t.db)
  await t.redis.flushall()
  t.gemini.reset()
})

const analyze = (user: string, extra: Record<string, unknown> = {}) => client(t, user).post('/api/v1/five-us/analyze', { ...FIVE_US, ...extra })
const lastOutcome = async () => (await t.db.query('SELECT outcome, attempts, total_tokens FROM ai_usage_logs ORDER BY created_at DESC LIMIT 1')).rows[0]

describe('Gemini resilience', () => {
  it('retries 429/503 with backoff and then succeeds', async () => {
    t.gemini.push({ kind: 'status', status: 429, retryDelay: '0.01s' }, { kind: 'status', status: 503 })
    const r = await analyze('u_retry')
    expect(r.statusCode).toBe(201)
    expect(t.gemini.calls).toHaveLength(3)
    expect((await lastOutcome()).attempts).toBe(3)
  })

  it('falls back to the backup model after the primary keeps failing', async () => {
    t.gemini.push({ kind: 'status', status: 503 }, { kind: 'status', status: 503 }, { kind: 'status', status: 503 })
    const r = await analyze('u_backup')
    expect(r.statusCode).toBe(201)
    expect(t.gemini.calls.map((c) => c.model)).toEqual(['fast-model', 'fast-model', 'fast-model', 'backup-model'])
  })

  it('returns 503 AI_BUSY when the provider keeps rate limiting, without leaking provider text', async () => {
    t.gemini.setDefault({ kind: 'status', status: 429 })
    const r = await analyze('u_429')
    expect(r.statusCode).toBe(503)
    expect(r.json().error.code).toBe('AI_BUSY')
    expect(r.headers['retry-after']).toBeTruthy()
    expect(r.body).not.toContain('SHOULD-NOT-LEAK')
    expect(r.body).not.toContain('test-key')
    expect((await lastOutcome()).outcome).toBe('rate_limited')
  })

  it('does not retry 400/401/403', async () => {
    for (const status of [400, 401, 403]) {
      t.gemini.reset()
      t.gemini.setDefault({ kind: 'status', status })
      const r = await analyze(`u_${status}`)
      expect(t.gemini.calls, String(status)).toHaveLength(1)
      expect(r.statusCode).toBeGreaterThanOrEqual(500)
      expect(r.body).not.toContain('SHOULD-NOT-LEAK')
    }
  })

  it('times out slow calls (504) and releases the reserved quota', async () => {
    t.gemini.setDefault({ kind: 'hang', ms: 3000 })
    const r = await analyze('u_slow')
    expect(r.statusCode).toBe(504)
    expect(r.json().error.code).toBe('AI_TIMEOUT')
    const usage = (await client(t, 'u_slow').get('/api/v1/usage/summary')).json().data.limits
    expect(usage.dailyTokens.used).toBe(0)
    expect(usage.dailyRequests.used).toBe(0) // failed operations do not use up the daily allowance
  })

  it('repairs one invalid JSON reply', async () => {
    t.gemini.push({ kind: 'invalid_json' })
    const r = await analyze('u_repair')
    expect(r.statusCode).toBe(201)
    expect(t.gemini.calls).toHaveLength(2)
  })

  it('fails with 502 when the AI keeps returning invalid output, and charges the tokens used', async () => {
    t.gemini.setDefault({ kind: 'invalid_json' })
    const r = await analyze('u_invalid')
    expect(r.statusCode).toBe(502)
    expect(r.json().error.code).toBe('AI_INVALID_OUTPUT')
    const row = await lastOutcome()
    expect(row.outcome).toBe('invalid_output')
    expect(row.total_tokens).toBe(440)
  })

  it('maps safety blocks to 422', async () => {
    t.gemini.push({ kind: 'blocked' })
    const r = await analyze('u_blocked')
    expect(r.statusCode).toBe(422)
    expect(r.json().error.code).toBe('AI_BLOCKED')
  })

  it('rejects an advantage that invents qualifications (repair, then fail)', async () => {
    await analyze('u_mba')
    const invented = {
      statement: 'My unfair advantage is my MBA from Harvard and 10 years of consulting.',
      explanation: 'As a certified consultant with a PhD I can lead any team in the world.',
      grounding: [{ claim: 'x', source: 'love', quote: 'Teaching kids to read' }, { claim: 'y', source: 'help', quote: 'Neighbours ask me' }],
    }
    t.gemini.push({ kind: 'custom', body: invented }, { kind: 'custom', body: invented })
    const r = await client(t, 'u_mba').post('/api/v1/advantage/generate', {})
    expect(r.statusCode).toBe(502)
    expect((await t.db.query('SELECT count(*)::int n FROM unfair_advantages')).rows[0].n).toBe(0)
  })

  it('keeps the honest first answer when only its style was wrong and the rewrite is worse', async () => {
    await analyze('u_style')
    const grounding = [{ claim: 'Teaches reading', source: 'love', quote: 'Teaching kids to read' }, { claim: 'Helps neighbours', source: 'help', quote: 'Neighbours ask me' }]
    t.gemini.push(
      { kind: 'custom', body: { statement: 'My unfair advantage is teaching.', explanation: 'You already help kids with their reading.', grounding, inputCheck: { clear: true, unclear: [] } } },
      { kind: 'custom', body: { statement: 'My unfair advantage is my MBA from Harvard.', explanation: 'You are a certified consultant with a PhD.', grounding, inputCheck: { clear: true, unclear: [] } } },
    )
    const r = await client(t, 'u_style').post('/api/v1/advantage/generate', {})
    expect(r.statusCode).toBe(201)
    expect(r.json().data.statement).toBe('My unfair advantage is teaching.')
  })

  it('accepts the repaired answer when the model fixes an invented qualification', async () => {
    await analyze('u_fix')
    t.gemini.push({ kind: 'custom', body: { statement: 'My unfair advantage is my MBA.', explanation: 'An MBA plus lived experience of moving countries.', grounding: [{ claim: 'x', source: 'love', quote: 'Teaching kids to read' }, { claim: 'y', source: 'help', quote: 'Neighbours ask me' }] } })
    const r = await client(t, 'u_fix').post('/api/v1/advantage/generate', {})
    expect(r.statusCode).toBe(201)
    expect(r.json().data.statement).not.toMatch(/MBA/)
  })

  it('kill switch stops AI calls with 503 but stored results are still served', async () => {
    await runWorkflow(t, 'u_kill', 'advantage')
    await t.app.inject({ method: 'POST', url: '/api/v1/admin/ai-kill-switch', payload: { enabled: true }, headers: { 'x-admin-token': 'admin-token-for-tests-0123456789abcdef' } })
    const calls = t.gemini.calls.length
    const fresh = await client(t, 'u_kill').post('/api/v1/business/discover', { location: { country: 'US' } })
    expect(fresh.statusCode).toBe(503)
    expect(fresh.json().error.code).toBe('AI_DISABLED')
    const reused = await analyze('u_kill')
    expect(reused.statusCode).toBe(200)
    expect(t.gemini.calls.length).toBe(calls)
    const audit = await t.db.query("SELECT action, actor_type FROM audit_logs WHERE action LIKE 'admin.%'")
    expect(audit.rows[0]).toEqual({ action: 'admin.ai_kill_switch.on', actor_type: 'admin_token' })
    await t.redis.del('hfb:ai:kill')
  })
})

describe('one central model', () => {
  it('uses GEMINI_MODEL for quick and deep steps and never switches by itself', async () => {
    const t2 = await testApp({ GEMINI_MODEL: 'gemini-3.8-flash', GEMINI_MAX_RETRIES: '1' })
    try {
      expect([t2.deps.gemini.modelFor('fast'), t2.deps.gemini.modelFor('deep')]).toEqual(['gemini-3.8-flash', 'gemini-3.8-flash'])
      t2.gemini.setDefault({ kind: 'status', status: 503 })
      expect((await client(t2, 'u_one_model').post('/api/v1/five-us/analyze', FIVE_US)).statusCode).toBe(502)
      expect(t2.gemini.calls.map((c) => c.model)).toEqual(['gemini-3.8-flash', 'gemini-3.8-flash'])
    } finally {
      await t2.close()
    }
  })
})
