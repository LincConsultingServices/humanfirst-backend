// Whose AI allowance is used, and the whole service's daily spend and search limits.
import { afterEach, describe, expect, it } from 'vitest'
import { client, FIVE_US, mint, resetDb, runWorkflow, testApp, type TestApp } from './helpers/setup.js'

let t: TestApp
afterEach(async () => t.close())
async function start(env: Parameters<typeof testApp>[0] = {}) {
  t = await testApp(env)
  await resetDb(t.db)
}
const analyze = (sub: string, claims: Parameters<typeof mint>[1] = {}, love = FIVE_US.love) => client(t, sub, claims).post('/api/v1/five-us/analyze', { ...FIVE_US, love })
const spent = () => t.deps.limits.spendToday()

describe('personal allowance', () => {
  it('a new journey does not bring a new allowance', async () => {
    await start({ QUOTA_GUEST_DAILY_REQUESTS: '2' })
    const guest = { bud: 'g_same_person', tier: 'guest', cip: '203.0.113.9' } as const
    expect((await analyze('fa_s1', guest)).statusCode).toBe(201)
    expect((await analyze('fa_s2', guest)).statusCode).toBe(201)
    const third = await analyze('fa_s3', guest)
    expect(third.statusCode).toBe(429)
    expect(third.json().error).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { limit: 'daily_requests' } })
    expect(third.json().error.message).toMatch(/sign in/i)
  })

  it('guests get smaller limits than members, and the summary says which applies', async () => {
    await start()
    const g = (await client(t, 'fa_g', { bud: 'g_person_1', tier: 'guest' }).get('/api/v1/usage/summary')).json().data
    const m = (await client(t, 'fa_m', { bud: 'u_person_1', tier: 'member' }).get('/api/v1/usage/summary')).json().data
    expect([g.tier, g.limits.dailyRequests.limit, g.limits.dailyTokens.limit, g.limits.monthlyTokens.limit]).toEqual(['guest', 15, 75_000, 150_000])
    expect([m.tier, m.limits.dailyRequests.limit, m.limits.dailyTokens.limit, m.limits.monthlyTokens.limit]).toEqual(['member', 40, 200_000, 1_000_000])
  })

  it('many guest ids behind one address share a daily limit, also across one IPv6 network', async () => {
    await start({ QUOTA_GUEST_IP_DAILY_REQUESTS: '2' })
    const codes = []
    for (let i = 0; i < 3; i++) codes.push((await analyze(`fa_n${i}`, { bud: `g_fresh_${i}`, tier: 'guest', cip: `2001:db8:1:2::${i + 1}` })).statusCode)
    expect(codes).toEqual([201, 201, 429])
    // the refused guest's own allowance is untouched, and another network still works
    const mine = (await client(t, 'fa_n2', { bud: 'g_fresh_2', tier: 'guest' }).get('/api/v1/usage/summary')).json().data.limits
    expect(mine.dailyRequests.used).toBe(0)
    expect((await analyze('fa_other', { bud: 'g_other_net', tier: 'guest', cip: '2001:db8:1:3::1' })).statusCode).toBe(201)
    // a member on the same network is not blocked by guests
    expect((await analyze('fa_member', { bud: 'u_member_1', tier: 'member', cip: '2001:db8:1:2::1' })).statusCode).toBe(201)
  })

  it('a forged X-Forwarded-For value does not escape the per-connection limit', async () => {
    await start({ RATE_LIMIT_EDGE_PER_MIN: '2' })
    const codes = []
    for (let i = 0; i < 4; i++) codes.push((await t.app.inject({ method: 'GET', url: '/api/v1/health', headers: { 'x-forwarded-for': `10.9.8.${i}, 203.0.113.50` } })).statusCode)
    expect(codes).toEqual([200, 200, 429, 429])
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/health', headers: { 'x-forwarded-for': '203.0.113.51' } })).statusCode).toBe(200)
  })

  it('one person can run two AI requests at once, not three, and the places are freed', async () => {
    await start()
    t.gemini.setDelay(1500)
    const who = { bud: 'u_parallel', tier: 'member' } as const
    const codes = (await Promise.all([1, 2, 3].map((n) => analyze(`fa_p${n}`, who)))).map((r) => r.statusCode).sort()
    expect(codes).toEqual([201, 201, 503])
    t.gemini.setDelay(0)
    expect((await analyze('fa_p4', who)).statusCode).toBe(201)
  })

  it('counts running requests per person exactly', async () => {
    await start()
    const [a, b] = await Promise.all([t.deps.limits.acquirePerson('p1'), t.deps.limits.acquirePerson('p1')])
    await expect(t.deps.limits.acquirePerson('p1')).rejects.toMatchObject({ code: 'AI_BUSY' })
    await a()
    const c = await t.deps.limits.acquirePerson('p1')
    await Promise.all([b(), c()])
    expect(await t.redis.zcard('hfb:ai:person:p1')).toBe(0)
  })

  it('limits validation reports per day; guests cannot make them; a failed report is given back', async () => {
    await start({ QUOTA_DAILY_REPORTS: '1', GEMINI_MAX_RETRIES: '0' })
    const member = client(t, 'fa_rep', { bud: 'u_reporter', tier: 'member' })
    const id = (await member.post('/api/v1/validator/ideas', { title: 'Reading club', description: 'A weekend reading club for children in my area.' })).json().data.id
    const report = (c: typeof member) => c.post(`/api/v1/validator/ideas/${id}/report`, {})
    const guest = await report(client(t, 'fa_rep', { bud: 'g_reporter', tier: 'guest' }))
    expect(guest.statusCode).toBe(429)
    expect(guest.json().error.message).toMatch(/sign in/i)
    t.gemini.setDefault({ kind: 'status', status: 500 })
    expect((await report(member)).statusCode).toBe(502)
    t.gemini.setDefault({ kind: 'ok' })
    expect((await report(member)).statusCode).toBe(201)
    expect((await report(member)).json().error).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { limit: 'daily_reports' } })
  })
})

describe('daily spend and searches for the whole service', () => {
  it('records the real cost and the real number of searches', async () => {
    await start()
    await runWorkflow(t, 'u_cost', 'business')
    // mock usage per call: 120 in, 100 out. five-us + advantage + research + ideas = 4 calls, 3 searches
    const s = await spent()
    expect(s.searches.used).toBe(3)
    expect(s.usd.used).toBeCloseTo((4 * (120 * 1.5 + 100 * 7.5)) / 1e6 + 3 * 0.014, 5)
  })

  it('stops all new AI at the daily budget, before calling Gemini, but still serves stored results', async () => {
    await start({ BUDGET_DAILY_USD: '0.2' })
    expect((await analyze('u_b1')).statusCode).toBe(201)
    await t.redis.set(`hfb:spend:usd:${new Date().toISOString().slice(0, 10)}`, '199000')
    const calls = t.gemini.calls.length
    const r = await analyze('u_b2')
    expect(r.statusCode).toBe(503)
    expect(r.json().error).toMatchObject({ code: 'AI_DISABLED' })
    expect(r.headers['retry-after']).toBeTruthy()
    expect(t.gemini.calls.length).toBe(calls)
    expect((await analyze('u_b1')).statusCode).toBe(200)
    // the refused person keeps their allowance
    expect((await client(t, 'u_b2').get('/api/v1/usage/summary')).json().data.limits.dailyTokens.used).toBe(0)
  })

  it('pauses guests first', async () => {
    await start({ BUDGET_DAILY_USD: '10', BUDGET_GUEST_PERCENT: '80' })
    await t.redis.set(`hfb:spend:usd:${new Date().toISOString().slice(0, 10)}`, '8000000')
    expect((await analyze('fa_g1', { bud: 'g_paused', tier: 'guest' })).statusCode).toBe(503)
    expect((await analyze('fa_m1', { bud: 'u_allowed', tier: 'member' })).statusCode).toBe(201)
  })

  it('stops research at the daily search limit while other AI steps keep working', async () => {
    await start({ BUDGET_DAILY_SEARCHES: '3' })
    await runWorkflow(t, 'u_search', 'advantage')
    const r = await client(t, 'u_search').post('/api/v1/business/discover', { location: { country: 'US' } })
    expect(r.json().error).toMatchObject({ code: 'AI_DISABLED' })
    expect((await analyze('u_search_2')).statusCode).toBe(201)
  })

  it('never lets parallel calls overshoot the budget', async () => {
    await start({ BUDGET_DAILY_USD: '1' })
    const got = await Promise.allSettled(Array.from({ length: 30 }, () => t.deps.limits.reserveSpend('member', 100_000, 0)))
    expect(got.filter((r) => r.status === 'fulfilled')).toHaveLength(10)
    expect((await spent()).usd.used).toBe(1)
  })

  it('counts timed-out calls towards spend but not against the person', async () => {
    await start({ GEMINI_TIMEOUT_MS: '200', GEMINI_MAX_RETRIES: '0', GEMINI_BACKUP_MODEL: 'gemini-3.5-flash' })
    t.gemini.setDefault({ kind: 'hang', ms: 600 })
    expect((await analyze('u_hang')).statusCode).toBe(504)
    expect((await spent()).usd.used).toBeGreaterThan(0)
    expect((await client(t, 'u_hang').get('/api/v1/usage/summary')).json().data.limits.dailyTokens.used).toBe(0)
  })

  it('someone who cancels mid-answer still uses up tokens', async () => {
    await start()
    const stop = new AbortController()
    t.gemini.setDelay(600)
    setTimeout(() => stop.abort(new Error('gone')), 150)
    const ctx = { userId: null as never, budget: { id: 'u_cancel', tier: 'member' as const, ip: null }, requestId: 'r', route: 'test', signal: stop.signal }
    await expect(t.deps.gemini.research({ ctx, stage: 'test', system: 's', query: 'q' })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' })
    expect((await t.deps.limits.usage('u_cancel')).dailyTokens.used).toBeGreaterThan(500)
    expect((await spent()).usd.used).toBeGreaterThan(0)
  })

  it('shows today\'s budget to an admin only', async () => {
    await start()
    expect((await t.app.inject({ method: 'GET', url: '/api/v1/admin/ai-budget' })).statusCode).toBe(401)
    const r = await t.app.inject({ method: 'GET', url: '/api/v1/admin/ai-budget', headers: { 'x-admin-token': 'admin-token-for-tests-0123456789abcdef' } })
    expect(r.json().data).toMatchObject({ usd: { used: 0, limit: 50 }, searches: { used: 0, limit: 1400 }, guestPercent: 80 })
  })
})
