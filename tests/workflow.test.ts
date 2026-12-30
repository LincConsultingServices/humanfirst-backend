import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { JobsProvider } from '../src/jobs/provider.js'
import { client, FIVE_US, resetDb, runWorkflow, testApp, type TestApp } from './helpers/setup.js'

let t: TestApp
beforeAll(async () => {
  t = await testApp()
})
afterAll(async () => t.close())
beforeEach(async () => {
  await resetDb(t.db)
  await t.redis.flushall()
  t.gemini.reset()
})

describe('full workflow', () => {
  it('runs Five U\'s → report and stores every stage', async () => {
    const c = client(t, 'u_flow')
    const five = await c.post('/api/v1/five-us/analyze', FIVE_US)
    expect(five.statusCode).toBe(201)
    expect(five.json().data.analysis.followUpQuestions).toHaveLength(5)
    // every quote kept is verbatim from the user's answer
    for (const th of five.json().data.analysis.themes) for (const q of th.quotes) expect(FIVE_US[th.u as keyof typeof FIVE_US].toLowerCase()).toContain(q.toLowerCase())

    const adv = await c.post('/api/v1/advantage/generate', { followUpAnswers: ['I tutor six kids every week'] })
    expect(adv.statusCode).toBe(201)
    expect(adv.json().data.statement).toMatch(/unfair advantage/i)

    const jobs = await c.post('/api/v1/jobs/discover', { location: { city: 'Houston', region: 'TX', country: 'US' } })
    expect(jobs.statusCode).toBe(201)
    const jd = jobs.json().data
    expect(jd.verified).toHaveLength(0)
    expect(jd.aiSuggested.length).toBeGreaterThanOrEqual(8)
    expect(jd.aiSuggested[0].employerTypes.length).toBeGreaterThanOrEqual(2)
    for (const j of jd.aiSuggested) {
      expect(j.sourceType).toBe('ai_suggested_role')
      expect(j.sourceUrl).toBeNull()
      expect(j.company).toBeNull()
      expect(j.label).toMatch(/not a job listing/)
    }
    expect(jd.notice).toMatch(/not open vacancies/)

    const biz = await c.post('/api/v1/business/discover', { location: { city: 'Houston', region: 'TX', country: 'US' } })
    expect(biz.statusCode).toBe(201)
    expect(biz.json().data.opportunities).toHaveLength(5) // always 5 to pick the top 3 from
    const first = biz.json().data.opportunities[0]
    expect(first.firstStep).toMatch(/\w/)
    expect(first.keywords.length).toBeGreaterThanOrEqual(3)
    expect(first.evidence[0]?.claim ?? "").not.toBe("Made-up statistic")
    // evidence keeps only URLs returned by search grounding; the fabricated one became an assumption
    expect(first.evidence.map((e: { url: string }) => e.url)).toEqual(['https://example.org/source-1'])
    expect(first.assumptions).toContain('Made-up statistic')

    const match = await c.post('/api/v1/opportunities/match', {})
    expect(match.statusCode).toBe(200)
    expect(match.json().data.method).toBe('deterministic')

    const sel = await c.post('/api/v1/opportunities/select', { kind: 'business', opportunityId: first.id, rank: 1 })
    expect(sel.statusCode).toBe(201)
    const selJob = await c.post('/api/v1/opportunities/select', { kind: 'job', opportunityId: jd.aiSuggested[0].id, rank: 2 })
    expect(selJob.statusCode).toBe(201)

    const port = await c.post('/api/v1/portfolio/generate', { selectionId: sel.json().data.id })
    expect(port.statusCode).toBe(201)
    expect(port.json().data.variant).toBe('business')
    const portJob = await c.post('/api/v1/portfolio/generate', { selectionId: selJob.json().data.id })
    expect(portJob.json().data.variant).toBe('job')

    const val = await c.post('/api/v1/validation/run', { selectionId: sel.json().data.id })
    expect(val.statusCode).toBe(201)
    const v = val.json().data
    expect(v.status).toBe('ai_assessed')
    expect(v.aiAssessment.type).toBe('ai_assessment')
    expect(v.realWorldValidation.validated).toBe(false)
    expect(v.aiAssessment.scorecard).toHaveLength(6)

    const ev = await c.post(`/api/v1/validation/${v.id}/evidence`, { experiment: 'Posted in parents group', result: '7 parents replied', outcome: 'supports' })
    expect(ev.statusCode).toBe(200)
    expect(ev.json().data.status).toBe('real_world_in_progress')
    expect(ev.json().data.realWorldValidation.evidence[0].recordedBy).toBe('user')

    const rep = await c.post('/api/v1/reports/generate', {})
    expect(rep.statusCode).toBe(201)
    const content = rep.json().data.content
    expect(content.opportunities).toHaveLength(2)
    expect(content.summary.type).toBe('ai_generated')
    expect(content.unfairAdvantage.id).toBe(adv.json().data.id)

    const list = await c.get('/api/v1/reports')
    expect(list.json().data).toHaveLength(1)

    const usage = await c.get('/api/v1/usage/summary')
    expect(usage.json().data.limits.dailyRequests.used).toBeGreaterThan(0)
    expect(usage.json().data.limits.dailyTokens.used).toBeGreaterThan(0)

    const logs = await t.db.query("SELECT count(*)::int n, sum(attempts)::int attempts, sum(total_tokens)::int tok FROM ai_usage_logs WHERE outcome = 'ok'")
    expect(logs.rows[0].attempts).toBe(t.gemini.calls.length) // every Gemini call is logged; a rewrite is an extra attempt on the same row
    expect(logs.rows[0].tok).toBe(220 * t.gemini.calls.length)
    expect(t.gemini.calls.every((x) => x.apiKeyPresent)).toBe(true)
  })

  it('does not call Gemini again for completed stages with the same input', async () => {
    const c = client(t, 'u_reuse')
    await runWorkflow(t, 'u_reuse', 'validation')
    const before = t.gemini.calls.length
    const again = await c.post('/api/v1/five-us/analyze', FIVE_US)
    expect(again.statusCode).toBe(200)
    expect(again.json().meta.reused).toBe(true)
    expect((await c.post('/api/v1/advantage/generate', { followUpAnswers: ['I tutor six kids every week'] })).json().meta.reused).toBe(true)
    expect((await c.post('/api/v1/business/discover', { location: { city: 'Houston', region: 'TX', country: 'US' } })).json().meta.reused).toBe(true)
    expect(t.gemini.calls.length).toBe(before)

    const regen = await c.post('/api/v1/five-us/analyze', { ...FIVE_US, regenerate: true })
    expect(regen.statusCode).toBe(201)
    expect(t.gemini.calls.length).toBe(before + 1)
  })

  it('builds ideas and jobs for the picked problems, and marks emerging titles', async () => {
    await runWorkflow(t, 'u_picked', 'advantage')
    const c = client(t, 'u_picked')
    const location = { city: 'Houston', region: 'TX', country: 'US' }
    const painPoints = ['Parents nearby cannot find affordable help. (who has it: Local parents)']
    const biz = await c.post('/api/v1/business/discover', { location, painPoints, count: 7 })
    expect(biz.json().data.opportunities).toHaveLength(7)
    const jobs = await c.post('/api/v1/jobs/discover', { location, painPoints })
    const mentor = jobs.json().data.aiSuggested.find((j: { title: string }) => j.title === 'Peer Mentor')
    expect(mentor.emerging).toBe(true)
    expect(jobs.json().data.aiSuggested.filter((j: { emerging: boolean }) => j.emerging)).toHaveLength(1)
    const sel = await c.post('/api/v1/opportunities/select', { kind: 'job', opportunityId: mentor.id, rank: 1 })
    expect(sel.statusCode).toBe(201)
    expect((await c.get('/api/v1/opportunities/selected')).json().data[0].title).toBe('Peer Mentor')
    expect((await c.post('/api/v1/business/discover', { location, count: 50 })).statusCode).toBe(400)
    // all 3 problems written by hand → 10 new ideas; Gemini refuses the size limits of a list this long
    const ten = await c.post('/api/v1/business/discover', { location, painPoints, count: 10 })
    expect(ten.json().data.opportunities).toHaveLength(10)
    const asked = t.gemini.calls.filter((x) => x.stage === 'business_ideas').at(-1)!
    expect(asked.schema).not.toContain('maxItems')
    expect(asked.prompt).toContain('PICKED PROBLEMS')
  })

  it('stage preconditions return 409', async () => {
    const c = client(t, 'u_pre')
    expect((await c.post('/api/v1/advantage/generate', {})).statusCode).toBe(409)
    expect((await c.post('/api/v1/jobs/discover', { location: { country: 'US' } })).statusCode).toBe(409)
    expect((await c.post('/api/v1/reports/generate', {})).statusCode).toBe(409)
  })

  it('validates input with field-level errors', async () => {
    const c = client(t, 'u_val')
    const r = await c.post('/api/v1/five-us/analyze', { ...FIVE_US, love: 'x' })
    expect(r.statusCode).toBe(400)
    expect(r.json().error.code).toBe('VALIDATION_FAILED')
    expect(r.json().error.details[0].path).toBe('love')
  })

  it('paginates reports with a cursor', async () => {
    const c = client(t, 'u_pages')
    await runWorkflow(t, 'u_pages', 'advantage')
    for (let i = 0; i < 3; i++) await c.post('/api/v1/reports/generate', { regenerate: true, includeSummary: false })
    const p1 = (await c.get('/api/v1/reports?limit=2')).json()
    expect(p1.data).toHaveLength(2)
    const p2 = (await c.get(`/api/v1/reports?limit=2&cursor=${p1.meta.nextCursor}`)).json()
    expect(p2.data).toHaveLength(1)
    expect(p2.meta.nextCursor).toBeNull()
    expect((await c.get('/api/v1/reports?cursor=garbage')).statusCode).toBe(400)
  })

  it('streams progress and result over SSE when asked', async () => {
    const c = client(t, 'u_sse')
    const r = await c.post('/api/v1/five-us/analyze', FIVE_US, { accept: 'text/event-stream' })
    expect(r.headers['content-type']).toContain('text/event-stream')
    expect(r.body).toContain('event: progress')
    expect(r.body).toContain('event: result')
    expect(r.headers['x-request-id']).toBeTruthy()
  })
})

describe('verified job listings', () => {
  it('labels provider listings as verified and keeps AI roles separate', async () => {
    const fake: JobsProvider = {
      name: 'adzuna',
      search: async ({ what }) => [{ externalId: `id-${what}`, title: `${what} (listing)`, company: 'Acme', location: 'Houston, TX', description: 'Real listing', url: `https://www.adzuna.com/details/${encodeURIComponent(what)}`, postedAt: new Date().toISOString(), salary: null }],
    }
    const t2 = await testApp({}, { jobs: fake })
    try {
      await runWorkflow(t2, 'u_jobs', 'advantage')
      const r = await client(t2, 'u_jobs').post('/api/v1/jobs/discover', { location: { city: 'Houston', region: 'TX', country: 'US' } })
      const d = r.json().data
      expect(d.provider).toBe('adzuna')
      expect(d.verified.length).toBeGreaterThan(0)
      for (const v of d.verified) {
        expect(v.sourceType).toBe('verified_listing')
        expect(v.sourceUrl).toMatch(/^https:\/\/www\.adzuna\.com\//)
        expect(v.label).toBe('Live listing from adzuna')
      }
      for (const a of d.aiSuggested) expect(a.verified).toBe(false)
    } finally {
      await t2.close()
    }
  })

  it('reports a provider outage instead of inventing listings', async () => {
    const broken: JobsProvider = { name: 'adzuna', search: async () => { throw new Error('down') } }
    const t2 = await testApp({}, { jobs: broken })
    try {
      await runWorkflow(t2, 'u_jobs2', 'advantage')
      const d = (await client(t2, 'u_jobs2').post('/api/v1/jobs/discover', { location: { city: 'Houston', country: 'US' } })).json().data
      expect(d.verified).toHaveLength(0)
      expect(d.notice).toMatch(/could not be fully loaded/)
    } finally {
      await t2.close()
    }
  })
})
