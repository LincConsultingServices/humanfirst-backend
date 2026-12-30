import { describe, expect, it } from 'vitest'
import { inventedClaims, splitLessons, weakAdvantage } from '../src/modules/advantage.js'
import { weakPortfolio } from '../src/modules/portfolio.js'
import { factsOnce, payFirst, weakPayEvidence } from '../src/modules/business.js'
import { z } from 'zod'
import { parseTrimmed } from '../src/ai/gemini.js'
import { expandCitations, inventedQualifications, keepRealQuotes, sourceUrlFor, splitEvidence } from '../src/ai/guards.js'
import { AiLimits } from '../src/ai/limits.js'
import { loadConfig } from '../src/config.js'
import { createMetrics } from '../src/lib/metrics.js'
import { createRedis } from '../src/lib/redis.js'
import { hashInput, stableStringify } from '../src/lib/util.js'
import { PUBLIC_KEY_PEM } from './helpers/setup.js'

describe('guards', () => {
  const words = 'I taught myself bookkeeping. I moved countries at fifteen.'
  it('flags qualifications the user never stated', () => {
    expect(inventedQualifications('She holds an MBA and is a certified accountant with 10 years of experience', words)).toMatch(/MBA|certified|10 years/)
  })
  it('allows qualifications the user did state', () => {
    expect(inventedQualifications('Has a bachelor\'s degree', "I finished my bachelor's degree in 2019")).toBeNull()
    expect(inventedQualifications('Self-taught bookkeeping', words)).toBeNull()
  })
  it('keeps only verbatim quotes', () => {
    expect(keepRealQuotes([{ quote: 'taught myself bookkeeping' }, { quote: 'ran a Fortune 500 company' }], words)).toHaveLength(1)
  })
  it('moves uncited evidence to assumptions', () => {
    const r = splitEvidence(
      [{ claim: 'real', sourceUrl: 'https://a.example/1' }, { claim: 'fake', sourceUrl: 'https://made-up.example' }],
      ['existing'],
      [{ url: 'https://a.example/1', title: 'A' }],
    )
    expect(r.evidence).toEqual([{ claim: 'real', url: 'https://a.example/1', title: 'A' }])
    expect(r.assumptions).toEqual(['existing', 'fake'])
  })
})

describe('citations and limits', () => {
  const sources = [{ url: 'https://a.example/1' }, { url: 'https://b.example/2' }]
  it('turns source numbers into the real links and drops unknown numbers', () => {
    expect(sourceUrlFor('2', sources)).toBe('https://b.example/2')
    expect(sourceUrlFor('[1]', sources)).toBe('https://a.example/1')
    expect(sourceUrlFor('9', sources)).toBe('')
    expect(expandCitations('Tutors charge $30 [1, 2].', sources)).toBe('Tutors charge $30 [https://a.example/1] [https://b.example/2].')
    expect(expandCitations('No such source [7]', sources)).toBe('No such source')
  })
  it('trims long texts and lists instead of failing the whole answer', () => {
    const S = z.object({ a: z.array(z.object({ x: z.string().max(12) })).max(1) })
    const raw = { a: [{ x: 'one two three four' }, { x: 'ok' }] }
    const fixed = parseTrimmed(S, raw)
    expect(fixed.success && fixed.data.a).toEqual([{ x: 'one two…' }])
    expect(parseTrimmed(S, { a: [{ x: 5 }] }).success).toBe(false) // wrong data is still rejected
  })
})

describe('hashing', () => {
  it('is stable across key order', () => {
    expect(stableStringify({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":2}],"b":1}')
    expect(hashInput({ x: 1, y: 2 })).toBe(hashInput({ y: 2, x: 1 }))
  })
})

describe('config', () => {
  const base = { DATABASE_URL: 'postgres://x', REDIS_URL: 'redis://x', AUTH_ASSERTION_PUBLIC_KEY: 'k' }
  it('refuses memory redis and missing CORS in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', REDIS_URL: 'memory://', CORS_ORIGINS: 'https://a' })).toThrow(/memory/)
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/CORS_ORIGINS/)
  })
  it('never echoes secret values in errors', () => {
    try {
      loadConfig({ REDIS_URL: 'redis://x', AUTH_ASSERTION_PUBLIC_KEY: 'k', GEMINI_API_KEY: 'AIzaSECRET', PORT: 'not-a-port' })
    } catch (e) {
      expect(String(e)).not.toContain('AIzaSECRET')
    }
  })
})

describe('quota reservation (Redis Lua)', async () => {
  const redis = await createRedis('memory://')
  const config = loadConfig({ DATABASE_URL: 'postgres://x', REDIS_URL: 'memory://', AUTH_ASSERTION_PUBLIC_KEY: PUBLIC_KEY_PEM, QUOTA_DAILY_REQUESTS: '2', QUOTA_DAILY_TOKENS: '1000', QUOTA_MONTHLY_TOKENS: '1500' })
  const limits = new AiLimits(redis, config, createMetrics())

  it('reserves, reconciles and releases atomically', async () => {
    await redis.flushall()
    const r1 = await limits.reserve('u1', 1, 600)
    await expect(limits.reserve('u1', 0, 600)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
    await limits.reconcile(r1, 200) // provider used less than estimated
    expect((await limits.usage('u1')).dailyTokens.used).toBe(200)
    const r2 = await limits.reserve('u1', 1, 700)
    await limits.release(r2)
    const u = await limits.usage('u1')
    expect(u.dailyTokens.used).toBe(200)
    expect(u.dailyRequests.used).toBe(1)
  })
  it('enforces daily request and monthly token limits', async () => {
    await redis.flushall()
    await limits.reserve('u2', 1, 0)
    await limits.reserve('u2', 1, 0)
    await expect(limits.reserve('u2', 1, 0)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', details: { limit: 'daily_requests' } })
    await redis.set(`hfb:q:tok:m:u3:${new Date().toISOString().slice(0, 7)}`, '1400')
    await expect(limits.reserve('u3', 0, 200)).rejects.toMatchObject({ details: { limit: 'monthly_tokens' } })
  })
  it('never lets concurrent reservations overshoot the budget', async () => {
    await redis.flushall()
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => limits.reserve('u4', 0, 100)))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10)
    expect((await limits.usage('u4')).dailyTokens.used).toBe(1000)
  })
  it('global semaphore caps concurrent AI work', async () => {
    await redis.flushall()
    const c2 = loadConfig({ DATABASE_URL: 'postgres://x', REDIS_URL: 'memory://', AUTH_ASSERTION_PUBLIC_KEY: PUBLIC_KEY_PEM, AI_GLOBAL_CONCURRENCY: '2', AI_QUEUE_WAIT_MS: '200' })
    const l2 = new AiLimits(redis, c2, createMetrics())
    let active = 0
    let peak = 0
    const job = () =>
      l2.withSlot(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise((r) => setTimeout(r, 400))
        active--
      })
    const results = await Promise.allSettled([job(), job(), job()])
    expect(peak).toBeLessThanOrEqual(2)
    expect(results.filter((r) => r.status === 'rejected')[0]).toMatchObject({ reason: { code: 'AI_BUSY' } })
  })
})

describe('withoutSizeLimits', () => {
  it('drops length and count limits but keeps the structure', async () => {
    const { withoutSizeLimits } = await import('../src/ai/gemini.js')
    const out = withoutSizeLimits({ type: 'object', properties: { a: { type: 'string', minLength: 2, maxLength: 9 }, b: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', maxLength: 4 } }, c: { enum: ['x'] } }, required: ['a'] })
    expect(out).toEqual({ type: 'object', properties: { a: { type: 'string' }, b: { type: 'array', items: { type: 'string' } }, c: { enum: ['x'] } }, required: ['a'] })
  })
})

describe('factsOnce', () => {
  it('lets one price prove only one idea', () => {
    const r = factsOnce([
      { evidence: [{ claim: 'Mediation costs $4,000 to $8,000', source: '1' }] },
      { evidence: [{ claim: 'A package is $4,000 to $8,000', source: '1' }, { claim: 'Tutors charge $30 per hour', source: '2' }, { claim: 'Many parents ask for help', source: '1' }] },
    ])
    expect(r[0].evidence).toHaveLength(1)
    expect(r[1].evidence.map((e) => e.claim)).toEqual(['Tutors charge $30 per hour', 'Many parents ask for help'])
  })
})

describe('weakAdvantage', () => {
  const EXPL = 'You turn difficult life experiences into lessons that help you lead, connect with, and understand people.'
  const I = 'My unfair advantage is that I have learned to '
  const GOOD = I + 'treat everyone equally, trust my own decisions, stay focused on clear goals, build connections despite limited resources, and respect people for who they are.'
  it('accepts one sentence of lessons with the hidden strength', () => {
    expect(weakAdvantage(GOOD, EXPL)).toBeNull()
    expect(splitLessons(GOOD)).toEqual(['treat everyone equally', 'trust my own decisions', 'stay focused on clear goals', 'build connections despite limited resources', 'respect people for who they are'])
    expect(splitLessons(I + 'stay calm and ask for help.')).toEqual(['stay calm', 'ask for help'])
  })
  it('rejects the old skills-list style', () => {
    expect(weakAdvantage('My unfair advantage is that I have learned to be combining fullstack programming in Python and Java with versatile video editing experience, grounded by the resilience of a first-generation graduate who helps others.', EXPL)).toMatch(/generic wording/)
  })
  it('keeps private details out of a sentence they may read aloud', () => {
    expect(weakAdvantage('My unfair advantage is that I have learned to tell the truth, and save dollars for my family every week.', EXPL)).toMatch(/dollars/)
  })
  it('needs the shape, at least two lessons and a short hidden strength', () => {
    expect(weakAdvantage('My unfair advantage is teaching.', EXPL)).toMatch(/I have learned to/)
    expect(weakAdvantage(I + 'treat every single person I meet in the same fair way.', EXPL)).toMatch(/at least 2/)
    expect(weakAdvantage(I + 'listen and wait.', EXPL)).toMatch(/12-36 words/)
    expect(weakAdvantage(GOOD, 'This is a strength that helps people.')).toMatch(/starts with "You"/)
  })
})

describe('inventedClaims', () => {
  const SRC = 'I explain physics to my friends. I learned Python in school. I moved countries at 14 and helped my parents with forms.'
  it('allows what the person actually wrote', () => {
    expect(inventedClaims('My unfair advantage is explaining physics simply because I learned Python and moved countries at 14.', SRC)).toBeNull()
  })
  it('rejects tools and activities they never mentioned', () => {
    const r = inventedClaims('My unfair advantage is building Next.js websites for clients and organizing college events.', SRC)
    expect(r).toMatch(/Next\.js/)
    expect(r).toMatch(/websites/)
    expect(r).toMatch(/clients/)
    expect(r).toMatch(/events/)
  })
})

describe('weakPortfolio', () => {
  const KW = ['Java', 'Python', 'Debugging', 'Code Review', 'Student Mentoring', 'Technical Tutoring', 'Problem Solving', 'Curriculum Design']
  const good = { summary: 'Technical Tutor skilled in Java and Python who helps first-generation engineering students clear coding doubts calmly.', advantagePoints: ['Explained Java concepts to peers'], atsKeywords: KW }
  it('accepts a resume-style portfolio', () => expect(weakPortfolio(good)).toBeNull())
  it('keeps private hardships out of the resume', () => {
    expect(weakPortfolio({ ...good, summary: 'Tutor who survived money stress at home and moving state to state.' })).toMatch(/private hardships/)
  })
  it('wants resume voice and specific keywords', () => {
    expect(weakPortfolio({ ...good, summary: 'I bring a calm approach to tutoring.' })).toMatch(/resume voice/)
    expect(weakPortfolio({ ...good, atsKeywords: [...KW, 'Engineering', 'Learning Skills'] })).toMatch(/vague keywords \(Engineering, Learning Skills\)/)
  })
})

describe('pay evidence', () => {
  it('puts the claim that shows people pay first', () => {
    const ev = payFirst([{ claim: 'Immigrants are 14.5% of the food workforce' }, { claim: 'Bookkeepers in Austin charge $300 to $600 per month' }])
    expect(ev[0].claim).toMatch(/charge/)
  })
  it('asks for a rewrite only when no evidence shows paying', () => {
    expect(weakPayEvidence([{ title: 'A', evidence: [{ claim: 'Immigrants are 14.5% of the food workforce' }] }])).toMatch(/"A"/)
    expect(weakPayEvidence([{ title: 'A', evidence: [{ claim: 'Classes cost ₹500 per session' }] }])).toBeNull()
    expect(weakPayEvidence([{ title: 'A', evidence: [] }])).toBeNull()
    // a minority without proof is let through (a rewrite would double the visitor's wait); a majority is not
    const paid = { title: 'G', evidence: [{ claim: 'Classes cost $20' }] }
    const unpaid = { title: 'B', evidence: [{ claim: 'Many people cook at home' }] }
    expect(weakPayEvidence([paid, paid, paid, unpaid, unpaid])).toBeNull()
    expect(weakPayEvidence([paid, paid, unpaid, unpaid, unpaid])).toMatch(/"B"/)
  })
})
