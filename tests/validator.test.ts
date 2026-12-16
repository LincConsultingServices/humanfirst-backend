import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { groundReport, normaliseScorecard, recommend } from '../src/modules/validator.js'
import { client, resetDb, runWorkflow, testApp, type TestApp } from './helpers/setup.js'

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

const IDEA = { title: 'Reading circle', description: 'Small after-school reading groups for kids at the local library.', location: 'Houston, Texas' }

describe('business idea validator', () => {
  it('runs advisor chat → report → real-world result → new report', async () => {
    const c = client(t, 'u_val')
    const created = await c.post('/api/v1/validator/ideas', IDEA)
    expect(created.statusCode).toBe(201)
    const v = created.json().data
    expect(v.messages).toHaveLength(2)
    expect(v.messages[0]).toMatchObject({ role: 'user' })
    expect(v.messages[0].content).toContain('Reading circle')
    expect(v.messages[1].role).toBe('assistant')
    expect(v.reports).toEqual([])

    const msg = await c.post(`/api/v1/validator/ideas/${v.id}/messages`, { content: 'Parents pay, they use private tutors today.' })
    expect(msg.statusCode).toBe(200)
    expect(msg.json().data.messages).toHaveLength(4)

    const regen = await c.post(`/api/v1/validator/ideas/${v.id}/regenerate`)
    expect(regen.json().data.messages).toHaveLength(4) // last advisor reply replaced, not appended

    const rep = await c.post(`/api/v1/validator/ideas/${v.id}/report`, {})
    expect(rep.statusCode).toBe(201)
    const r1 = rep.json().data.reports[0]
    const a = r1.aiAssessment
    expect(a.type).toBe('ai_assessment')
    expect(a.disclaimer).toMatch(/not proof/i)
    expect(a.scorecard.map((s: { key: string }) => s.key)).toEqual(['fit', 'pain', 'demand', 'customer', 'competition', 'revenue', 'feasibility', 'acquisition', 'risk', 'readiness'])
    expect(a.total).toBe(a.scorecard.reduce((n: number, s: { score: number }) => n + s.score, 0))
    expect(a.maxTotal).toBe(100)
    expect(a.recommendation).toBe(recommend(a.total))
    // grounding: only facts citing a searched URL stay verified; invented competitors are not "found"
    expect(a.verifiedFacts).toHaveLength(1)
    expect(a.verifiedFacts[0]).toContain('https://example.org/source-1')
    expect(a.assumptions.some((x: string) => x.includes('made-up.example'))).toBe(true)
    expect(a.competitors.find((x: { name: string }) => x.name === 'Source one').verified).toBe(true)
    expect(a.competitors.find((x: { name: string }) => x.name === 'Imaginary Tutors Inc').verified).toBe(false)
    expect(a.sources.length).toBe(2)
    expect(a.experiments[0].id).toMatch(/^e_[0-9a-f]{12}$/)
    expect(rep.json().data.realWorldResults).toEqual([])

    const expId = a.experiments[0].id
    const rec = await c.put(`/api/v1/validator/ideas/${v.id}/experiments/${expId}`, { actualResult: '7 of 10 parents said they would pay $20 a month', meaning: 'Real interest' })
    expect(rec.statusCode).toBe(200)
    expect(rec.json().data.realWorldResults).toEqual([expect.objectContaining({ type: 'real_world_result', experimentId: expId, actualResult: '7 of 10 parents said they would pay $20 a month' })])
    // the AI report itself is untouched by the founder's result
    expect(rec.json().data.reports[0].aiAssessment.experiments[0].actualResult).toBeUndefined()

    t.gemini.reset()
    const rep2 = await c.post(`/api/v1/validator/ideas/${v.id}/report`, { title: 'Reading circle plus' })
    expect(rep2.statusCode).toBe(201)
    const d2 = rep2.json().data
    expect(d2.title).toBe('Reading circle plus')
    expect(d2.reports.map((r: { version: number }) => r.version)).toEqual([1, 2])
    // the experiment that has a result carries over with the same id, and the result reached the prompt
    expect(d2.reports[1].aiAssessment.experiments[0].id).toBe(expId)
    expect(d2.realWorldResults).toHaveLength(1)

    const unknown = await c.put(`/api/v1/validator/ideas/${v.id}/experiments/e_000000000000`, { actualResult: 'x' })
    expect(unknown.statusCode).toBe(404)

    const listed = await c.get('/api/v1/validator/ideas')
    expect(listed.json().data).toEqual([expect.objectContaining({ id: v.id, reports: 2, latestTotal: d2.reports[1].aiAssessment.total })])
  })

  it('uses the journey context when the idea came from business discovery', async () => {
    const { biz } = await runWorkflow(t, 'u_val2', 'business')
    const c = client(t, 'u_val2')
    t.gemini.reset()
    const created = await c.post('/api/v1/validator/ideas', { ...IDEA, opportunityId: biz.data.opportunities[0].id })
    expect(created.statusCode).toBe(201)
    expect(created.json().data.opportunityId).toBe(biz.data.opportunities[0].id)
    expect(t.gemini.calls.map((x) => x.stage)).toEqual(['validator_advisor'])
  })

  it('keeps validations private and rejects bad input', async () => {
    const a = client(t, 'u_owner')
    const b = client(t, 'u_other')
    const v = (await a.post('/api/v1/validator/ideas', IDEA)).json().data
    expect((await b.get(`/api/v1/validator/ideas/${v.id}`)).statusCode).toBe(404)
    expect((await b.post(`/api/v1/validator/ideas/${v.id}/messages`, { content: 'hi' })).statusCode).toBe(404)
    expect((await b.post(`/api/v1/validator/ideas/${v.id}/report`, {})).statusCode).toBe(404)
    expect((await b.put(`/api/v1/validator/ideas/${v.id}/experiments/e_1`, { actualResult: 'x' })).statusCode).toBe(404)
    // someone else's business idea cannot be linked
    const { biz } = await runWorkflow(t, 'u_owner', 'business')
    expect((await b.post('/api/v1/validator/ideas', { ...IDEA, opportunityId: biz.data.opportunities[0].id })).statusCode).toBe(404)
    expect((await a.post('/api/v1/validator/ideas', { title: 'x', description: 'short' })).statusCode).toBe(400)
  })

  it('does not keep a half-created validation when the AI fails', async () => {
    const c = client(t, 'u_fail')
    t.gemini.setDefault({ kind: 'status', status: 400 })
    const res = await c.post('/api/v1/validator/ideas', IDEA)
    expect(res.statusCode).toBeGreaterThanOrEqual(400)
    expect((await c.get('/api/v1/validator/ideas')).json().data).toEqual([])
  })
})

describe('validator report helpers', () => {
  it('normalises the scorecard to the 10 dimensions (10 points each) and clamps scores', () => {
    const s = normaliseScorecard([
      { key: 'fit', label: 'x', score: 99, reason: 'r', evidence: '', missing: '', improvement: '' },
      { key: 'nope', label: 'Market Demand thing', score: -4, reason: 'r', evidence: '', missing: '', improvement: '' },
    ])
    expect(s).toHaveLength(10)
    expect(s.reduce((n, d) => n + d.weight, 0)).toBe(100)
    expect(s[0].score).toBe(10)
    expect(s[1].key).toBe('pain')
    expect(s[1].reason).toBe('Not assessed.')
    expect(s[2].score).toBe(0)
  })

  it('recommends by total', () => {
    expect(recommend(70)).toBe('GO')
    expect(recommend(50)).toBe('CONDITIONAL GO')
    expect(recommend(49)).toBe('NO-GO')
  })

  it('moves uncited facts to assumptions', () => {
    const g = groundReport(
      { verifiedFacts: ['A [https://a.org/1]', 'B [https://b.org]'], competitors: [{ name: 'Acme', type: 'Direct', notes: '', verified: true }], assumptions: [] } as never,
      { notes: 'nothing here', sources: [{ title: 'A', url: 'https://a.org/1' }] },
    )
    expect(g.verifiedFacts).toEqual(['A [https://a.org/1]'])
    expect(g.assumptions).toEqual(['Unconfirmed: B [https://b.org]'])
    expect(g.competitors[0].verified).toBe(false)
  })
})
