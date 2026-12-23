import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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

const idea = { title: 'After-school reading help', solution: 'I teach kids to read', audience: 'Parents' }
const job = { title: 'Reading Tutor', solution: 'I teach reading patiently', companies: ['Local schools'] }

describe('coach: improve and business plan', () => {
  it('needs an unfair advantage first', async () => {
    const r = await client(t, 'u_none').post('/api/v1/ideas/improve', { action: 'zero-budget', ideas: [idea] })
    expect(r.json().error.code).toBe('PRECONDITION_FAILED')
  })

  it('combines, makes a $0 version and gives skeptic criticisms', async () => {
    await runWorkflow(t, 'u_imp', 'advantage')
    const c = client(t, 'u_imp')
    const combine = await c.post('/api/v1/ideas/improve', { action: 'combine', ideas: [idea, { title: 'Homework club' }], painPoints: ['Kids fall behind'] })
    expect(combine.statusCode).toBe(200)
    expect(combine.json().data.idea.title).toBeTruthy()
    const zero = await c.post('/api/v1/ideas/improve', { action: 'zero-budget', ideas: [idea] })
    expect(zero.json().data.idea.risk).toMatch(/Low|Neutral|High/)
    const skeptic = await c.post('/api/v1/ideas/improve', { action: 'skeptic', job })
    expect(skeptic.json().data.criticisms).toHaveLength(3)
    expect((await c.post('/api/v1/ideas/improve', { action: 'combine', ideas: [idea] })).statusCode).toBe(400)
  })

  it('suggests 3 interview problems and writes the plan', async () => {
    await runWorkflow(t, 'u_plan', 'advantage')
    const c = client(t, 'u_plan')
    const opts = await c.post('/api/v1/plan/options', { job })
    expect(opts.json().data.options).toHaveLength(3)
    const plan = await c.post('/api/v1/plan/generate', { job, company: 'Lincoln High', problem: 'Students fall behind.', solution: 'Small reading groups.' })
    expect(plan.statusCode).toBe(200)
    expect(plan.json().data.interviewPitch).toBe("If I apply as a Reading Tutor at Lincoln High, this is the problem I'll solve starting on day one: Students fall behind.")
    expect(plan.json().data.resumeBullets).toHaveLength(3)
  })
})
