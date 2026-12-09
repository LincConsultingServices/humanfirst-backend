import { generateKeyPair } from 'jose'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mint, resetDb, testApp, type TestApp } from './helpers/setup.js'

let t: TestApp
beforeAll(async () => {
  t = await testApp()
})
afterAll(async () => t.close())
beforeEach(async () => {
  await resetDb(t.db)
  await t.redis.flushall()
})

const get = async (token?: string) => t.app.inject({ method: 'GET', url: '/api/v1/usage/summary', headers: token ? { authorization: `Bearer ${token}` } : {} })

describe('authentication', () => {
  it('rejects missing and malformed tokens with 401', async () => {
    expect((await get()).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/usage/summary', headers: { authorization: 'Basic abc' } })).statusCode).toBe(401)
    expect((await get('not.a.jwt')).statusCode).toBe(401)
  })
  it('accepts a valid assertion and creates the profile', async () => {
    const r = await get(await mint('u_alice'))
    expect(r.statusCode).toBe(200)
    const row = await t.db.query("SELECT email FROM user_profiles WHERE external_user_id = 'u_alice'")
    expect(row.rows[0].email).toBe('u_alice@example.com')
  })
  it('rejects wrong audience, wrong issuer, expired and foreign-key tokens', async () => {
    expect((await get(await mint('u_a', { aud: 'other-api' }))).statusCode).toBe(401)
    expect((await get(await mint('u_a', { iss: 'evil' }))).statusCode).toBe(401)
    expect((await get(await mint('u_a', { expS: -60 }))).statusCode).toBe(401)
    const other = await generateKeyPair('EdDSA')
    expect((await get(await mint('u_a', { key: other.privateKey }))).statusCode).toBe(401)
  })
  it('rejects a replayed assertion', async () => {
    const tok = await mint('u_replay')
    expect((await get(tok)).statusCode).toBe(200)
    const again = await get(tok)
    expect(again.statusCode).toBe(401)
    expect(again.json().error.code).toBe('UNAUTHENTICATED')
  })
  it('returns 403 for a disabled account', async () => {
    await get(await mint('u_disabled'))
    await t.db.query("UPDATE user_profiles SET disabled_at = now() WHERE external_user_id = 'u_disabled'")
    // profile cache is 15s; a new app instance reads the DB fresh
    const t2 = await testApp()
    try {
      const r = await t2.app.inject({ method: 'GET', url: '/api/v1/usage/summary', headers: { authorization: `Bearer ${await mint('u_disabled')}` } })
      expect(r.statusCode).toBe(403)
    } finally {
      await t2.close()
    }
  })
  it('health is public; every workflow route requires auth', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode).toBe(200)
    for (const url of ['five-us/analyze', 'advantage/generate', 'jobs/discover', 'business/discover', 'opportunities/match', 'opportunities/select', 'portfolio/generate', 'validation/run', 'reports/generate']) {
      const r = await t.app.inject({ method: 'POST', url: `/api/v1/${url}`, payload: {} })
      expect(r.statusCode, url).toBe(401)
    }
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/reports' })).statusCode).toBe(401)
  })
})

describe('admin', () => {
  it('requires the admin token or an admin user', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/admin/ai-kill-switch' })).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/admin/ai-kill-switch', headers: { 'x-admin-token': 'wrong' } })).statusCode).toBe(401)
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/admin/ai-kill-switch', headers: { authorization: `Bearer ${await mint('u_plain')}` } })).statusCode).toBe(403)
    const ok = await t.app.inject({ method: 'GET', url: '/api/v1/admin/ai-kill-switch', headers: { 'x-admin-token': 'admin-token-for-tests-0123456789abcdef' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().data.enabled).toBe(false)
  })
})
