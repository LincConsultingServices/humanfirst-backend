// The website's private storage: only its server may use it, and records behave like its old files did.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { client, mint, resetDb, testApp, type TestApp } from './helpers/setup.js'

let t: TestApp
beforeAll(async () => { t = await testApp() })
beforeEach(async () => resetDb(t.db))
afterAll(async () => t.close())

const AUD = 'human-first-backend:store'
const web = () => client(t, 'website', { aud: AUD })
const D = '/api/v1/store/docs'
const user = (id: string, email: string) => ({ id, email, passwordHash: 'scrypt$x$y', profile: { fullName: 'Ann' }, sessionIds: [] })

describe('who may use it', () => {
  it('refuses strangers, visitors and other senders', async () => {
    const codes = async (sub: string, claims = {}) => (await client(t, sub, claims).get(`${D}/users`)).statusCode
    expect((await t.app.inject({ method: 'GET', url: `${D}/users` })).statusCode).toBe(401)
    expect(await codes('u_visitor')).toBe(401)
    expect(await codes('website')).toBe(401)
    expect(await codes('u_visitor', { aud: AUD })).toBe(401)
    expect(await codes('website', { aud: AUD })).toBe(200)
  })
  it('the storage signature does not work on visitor routes, nor twice', async () => {
    expect((await client(t, 'website', { aud: AUD }).get('/api/v1/usage/summary')).statusCode).toBe(401)
    const authorization = `Bearer ${await mint('website', { aud: AUD })}`
    const go = () => t.app.inject({ method: 'GET', url: `${D}/users`, headers: { authorization } })
    expect([(await go()).statusCode, (await go()).statusCode]).toEqual([200, 401])
  })
})

describe('records', () => {
  it('stores, replaces and returns a record exactly, including key order', async () => {
    const doc = { id: 's_journey1', zeta: 1, a: { walked: 'x', love: 'y' }, text: 'मुंबई “quotes” 🚀 \u0000 end' }
    expect((await web().put(`${D}/sessions/s_journey1`, doc)).statusCode).toBe(200)
    const got = await web().get(`${D}/sessions/s_journey1`)
    expect(JSON.stringify(got.json().data)).toBe(JSON.stringify(doc))
    await web().put(`${D}/sessions/s_journey1`, { id: 's_journey1', zeta: 2 })
    expect((await web().get(`${D}/sessions/s_journey1`)).json().data).toEqual({ id: 's_journey1', zeta: 2 })
    expect((await web().get(`${D}/sessions/s_missing1`)).statusCode).toBe(404)
  })
  it('refuses bad collections, bad ids and mismatched ids', async () => {
    expect((await web().put(`${D}/secrets/s_journey1`, { id: 's_journey1' })).statusCode).toBe(400)
    expect((await web().put(`${D}/sessions/bad!`, { id: 'bad!' })).statusCode).toBe(400)
    expect((await web().put(`${D}/sessions/s_journey1`, { id: 's_journey2' })).statusCode).toBe(400)
  })
  it('accepts large journeys', async () => {
    expect((await web().put(`${D}/validations/v_large01`, { id: 'v_large01', text: 'x'.repeat(500_000) })).statusCode).toBe(200)
  })
  it('allows one account per email, also when two sign-ups arrive together', async () => {
    const r = await Promise.all([web().put(`${D}/users/u_first1`, user('u_first1', 'ann@example.com')), web().put(`${D}/users/u_second`, user('u_second', 'Ann@Example.com'))])
    expect(r.map((x) => x.statusCode).sort()).toEqual([200, 409])
    const found = (await web().get(`${D}/users?email=ANN@example.com`)).json().data.items
    expect(found).toHaveLength(1)
    // saving the same account again is fine
    expect((await web().put(`${D}/users/${found[0].id}`, found[0])).statusCode).toBe(200)
  })
  it('lists by person or journey, and pages through everything', async () => {
    for (let i = 0; i < 105; i++) await web().put(`${D}/plans/p_${String(i).padStart(4, '0')}`, { id: `p_${String(i).padStart(4, '0')}`, userId: i % 2 ? 'u_odd' : 'u_even', sessionId: `s_${i}` })
    const first = (await web().get(`${D}/plans`)).json().data
    const second = (await web().get(`${D}/plans?after=${first.next}`)).json().data
    expect([first.items.length, second.items.length, second.next]).toEqual([100, 5, null])
    expect((await web().get(`${D}/plans?userId=u_odd`)).json().data.items).toHaveLength(52)
    expect((await web().get(`${D}/plans?sessionId=s_7`)).json().data.items).toHaveLength(1)
  })
})

it('keeps analytics events and shared limits', async () => {
  await web().post('/api/v1/store/events', { event: 'agent_started', props: { sessionId: 's_1', event: 'spoof' } })
  expect((await web().get('/api/v1/store/events')).json().data.items).toMatchObject([{ event: 'agent_started', sessionId: 's_1' }])
  const hit = async (key: string) => (await web().post('/api/v1/store/hits', { key, max: 2, windowMs: 60_000 })).json().data.limited
  expect([await hit('a'), await hit('a'), await hit('a'), await hit('b')]).toEqual([false, false, true, false])
})
