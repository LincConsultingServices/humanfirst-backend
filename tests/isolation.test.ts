// Authorization: one user can never read, select or build on another user's data.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { client, resetDb, runWorkflow, testApp, type TestApp } from './helpers/setup.js'

let t: TestApp
let a: Awaited<ReturnType<typeof runWorkflow>>
let reportId: string

beforeAll(async () => {
  t = await testApp()
  await resetDb(t.db)
  a = await runWorkflow(t, 'u_alice', 'validation')
  reportId = (await client(t, 'u_alice').post('/api/v1/reports/generate', {})).json().data.id
})
afterAll(async () => t.close())

describe('cross-user isolation', () => {
  it('bob cannot select alice\'s opportunity', async () => {
    const r = await client(t, 'u_bob').post('/api/v1/opportunities/select', { kind: 'business', opportunityId: a.biz!.data.opportunities[0].id })
    expect(r.statusCode).toBe(404)
  })
  it('bob cannot generate a portfolio or validation from alice\'s selection', async () => {
    const bob = client(t, 'u_bob')
    expect((await bob.post('/api/v1/portfolio/generate', { selectionId: a.sel!.data.id })).statusCode).toBe(404)
    expect((await bob.post('/api/v1/validation/run', { selectionId: a.sel!.data.id })).statusCode).toBe(404)
  })
  it('bob cannot read alice\'s portfolio, validation or report', async () => {
    const bob = client(t, 'u_bob')
    expect((await bob.get(`/api/v1/portfolio/${a.port!.data.id}`)).statusCode).toBe(404)
    expect((await bob.get(`/api/v1/validation/${a.val!.data.id}`)).statusCode).toBe(404)
    expect((await bob.get(`/api/v1/reports/${reportId}`)).statusCode).toBe(404)
    expect((await bob.get('/api/v1/reports')).json().data).toHaveLength(0)
  })
  it('bob cannot add evidence to or unselect alice\'s records', async () => {
    const bob = client(t, 'u_bob')
    expect((await bob.post(`/api/v1/validation/${a.val!.data.id}/evidence`, { experiment: 'x x x', result: 'hijack', outcome: 'supports' })).statusCode).toBe(404)
    expect((await bob.del(`/api/v1/opportunities/selected/${a.sel!.data.id}`)).statusCode).toBe(404)
  })
  it('bob cannot use alice\'s five U\'s or advantage ids', async () => {
    const bob = client(t, 'u_bob')
    expect((await bob.post('/api/v1/advantage/generate', { fiveUsResponseId: a.five.data.id })).statusCode).toBe(404)
    expect((await bob.post('/api/v1/jobs/discover', { advantageId: a.adv.data.id, location: { country: 'US' } })).statusCode).toBe(404)
  })
  it('alice still sees her own data', async () => {
    const alice = client(t, 'u_alice')
    expect((await alice.get(`/api/v1/reports/${reportId}`)).statusCode).toBe(200)
    expect((await alice.get(`/api/v1/validation/${a.val!.data.id}`)).statusCode).toBe(200)
  })
})
