import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { obviousGibberish } from '../src/ai/inputCheck.js'
import { MODEL_UNCLEAR } from './helpers/geminiMock.js'
import { client, FIVE_US, resetDb, testApp, type TestApp } from './helpers/setup.js'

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

// The exact answers from the reported issue.
const MASHED = { love: 'edfgb', help: 'sdfwerwe', learned: '2w3ertg', survived: '23ty', walked: 'qwerty' }

describe('quick pre-check (no AI)', () => {
  it('flags keyboard mashing and placeholder symbols', () => {
    for (const s of ['edfgb', 'sdfwerwe', '2w3ertg', '23ty', 'asdf jkl', 'zxcvbn', 'dfgh', '...', '123']) expect(obviousGibberish(s), s).toBe(true)
  })
  it('never flags real answers, short ones, typos or other languages', () => {
    for (const s of [
      'Teaching kids to read', 'cooking', 'I fix bikes', 'property management', 'answer phones', 'Afghan food',
      'teachng kids', 'Grew up in the 1990s', 'saved 5k', 'yoga', 'Tôi thích dạy học', 'enseñar a leer', 'учу детей', 'ok so i help ppl w/ taxes',
    ]) expect(obviousGibberish(s), s).toBe(false)
  })
})

describe('unclear input is never turned into confident output', () => {
  it('rejects the reported Five U answers before any AI call and names each field', async () => {
    const res = await client(t, 'u_mash').post('/api/v1/five-us/analyze', MASHED)
    expect(res.statusCode).toBe(422)
    const err = res.json().error
    expect(err.code).toBe('UNCLEAR_INPUT')
    expect(err.message).toMatch(/couldn't understand your “Love” answer, .*“Walked” answer/)
    expect(err.details.fields.map((f: { field: string }) => f.field)).toEqual(['love', 'help', 'learned', 'survived', 'walked'])
    expect(t.gemini.calls).toHaveLength(0) // no tokens spent
    const saved = await t.db.query('SELECT count(*)::int AS n FROM five_us_responses')
    expect(saved.rows[0].n).toBe(0)
  })

  it('rejects only the one bad answer when the rest are real', async () => {
    const res = await client(t, 'u_one').post('/api/v1/five-us/analyze', { ...FIVE_US, learned: 'sdfgh' })
    expect(res.statusCode).toBe(422)
    expect(res.json().error.message).toContain('“Learned” answer.')
    expect(res.json().error.details.fields).toHaveLength(1)
  })

  it('stops when the AI itself judges an answer meaningless', async () => {
    const res = await client(t, 'u_model').post('/api/v1/five-us/analyze', { ...FIVE_US, survived: `${MODEL_UNCLEAR} zibber` })
    expect(res.statusCode).toBe(422)
    expect(res.json().error).toMatchObject({ code: 'UNCLEAR_INPUT', details: { fields: [{ field: 'survived' }] } })
    expect(t.gemini.calls).toHaveLength(1)
    const saved = await t.db.query('SELECT count(*)::int AS n FROM five_us_responses')
    expect(saved.rows[0].n).toBe(0) // the unclear draft is not kept
  })

  it('reports what the quick check and the AI found together, in one message', async () => {
    const res = await client(t, 'u_both').post('/api/v1/five-us/analyze', { ...FIVE_US, love: 'weg, edfgb', learned: 'sdfgh', survived: `${MODEL_UNCLEAR} zibber` })
    expect(res.statusCode).toBe(422)
    expect(res.json().error.details.fields.map((f: { field: string }) => f.field)).toEqual(['learned', 'survived'])
    expect(res.json().error.message).toContain('“Learned” answer and “Survived” answer')
    expect(t.gemini.calls).toHaveLength(1) // not everything was gibberish, so the AI checked the rest
  })

  it('checks follow-up answers by question number, and skips blank ones', async () => {
    const c = client(t, 'u_follow')
    expect((await c.post('/api/v1/five-us/analyze', FIVE_US)).statusCode).toBe(201)
    const bad = await c.post('/api/v1/advantage/generate', { followUpAnswers: ['I tutor six kids every week', '', 'asdfgh'] })
    expect(bad.statusCode).toBe(422)
    expect(bad.json().error.message).toContain('answer to question 3')
    const model = await c.post('/api/v1/advantage/generate', { followUpAnswers: ['I tutor six kids every week', `${MODEL_UNCLEAR}`] })
    expect(model.json().error).toMatchObject({ code: 'UNCLEAR_INPUT', details: { fields: [{ field: 'answer_2', label: 'answer to question 2' }] } })
    const ok = await c.post('/api/v1/advantage/generate', { followUpAnswers: ['I tutor six kids every week', ''] })
    expect(ok.statusCode).toBe(201)
  })

  it('rejects a meaningless location before searching', async () => {
    const c = client(t, 'u_loc')
    await c.post('/api/v1/five-us/analyze', FIVE_US)
    await c.post('/api/v1/advantage/generate', {})
    t.gemini.reset()
    const jobs = await c.post('/api/v1/jobs/discover', { location: { city: 'sdfgh', country: 'United States' } })
    expect(jobs.statusCode).toBe(422)
    expect(jobs.json().error.message).toContain('city')
    const biz = await c.post('/api/v1/business/discover', { location: { city: 'Houston', country: 'qwerty' } })
    expect(biz.json().error.message).toContain('country')
    expect(t.gemini.calls).toHaveLength(0)
  })

  it('validator: refuses a meaningless idea and keeps nothing', async () => {
    const c = client(t, 'u_idea')
    const mashed = await c.post('/api/v1/validator/ideas', { title: 'sdfg', description: 'asdf qwer zxcv dfgh' })
    expect(mashed.statusCode).toBe(422)
    expect(mashed.json().error.message).toContain('idea name and idea description')
    const model = await c.post('/api/v1/validator/ideas', { title: 'Shop idea', description: `${MODEL_UNCLEAR} for everyone around` })
    expect(model.json().error.code).toBe('UNCLEAR_INPUT')
    const list = await c.get('/api/v1/validator/ideas')
    expect(list.json().data).toEqual([])
  })
})

describe('meaningful unfair advantage', () => {
  it('asks the AI for one rewrite when the statement is a generic skills list, then keeps the rewrite', async () => {
    const c = client(t, 'u_generic')
    await c.post('/api/v1/five-us/analyze', FIVE_US)
    t.gemini.reset()
    const res = await c.post('/api/v1/advantage/generate', { followUpAnswers: ['MOCK_GENERIC please'] })
    expect(res.statusCode).toBe(201) // a style problem never blocks the person
    expect(t.gemini.calls.filter((x) => x.stage === 'unfair_advantage')).toHaveLength(2) // first try + one rewrite
  })
  it('accepts a good statement on the first try', async () => {
    const c = client(t, 'u_good')
    await c.post('/api/v1/five-us/analyze', FIVE_US)
    t.gemini.reset()
    const res = await c.post('/api/v1/advantage/generate', {})
    expect(res.json().data.statement).toMatch(/^My unfair advantage is that I have learned to help /)
    expect(t.gemini.calls.filter((x) => x.stage === 'unfair_advantage')).toHaveLength(1)
  })
})
