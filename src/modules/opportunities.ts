// Stage 5 – Matching (deterministic, no AI call) and selection (saved per user).
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from '../deps.js'
import { many, one } from '../db/client.js'
import { AppError, notFound } from '../lib/errors.js'
import { audit, parse, rateLimit, Uuid } from '../lib/http.js'
import { loadAdvantage } from './advantage.js'
import { toBusinessDto, type BusinessRow } from './business.js'
import { plainTitle, toJobDto, type JobRow } from './jobs.js'

const MatchBody = z.object({ advantageId: Uuid.optional(), limit: z.number().int().min(1).max(50).default(10) })
const SelectBody = z.object({ kind: z.enum(['job', 'business']), opportunityId: Uuid, rank: z.number().int().min(1).max(10).default(1) })
const MAX_SELECTIONS = 10

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3))
const overlap = (a: Set<string>, b: Set<string>) => {
  let n = 0
  for (const w of a) if (b.has(w)) n++
  return n
}

export type SelectionRow = {
  id: string
  user_id: string
  kind: 'job' | 'business'
  job_opportunity_id: string | null
  business_opportunity_id: string | null
  rank: number
  created_at: Date
}

/** Loads a selection plus its target opportunity, enforcing ownership. */
export async function loadSelection(deps: Deps, userId: string, id: string) {
  const sel = await one<SelectionRow>(deps.db, 'SELECT * FROM selected_opportunities WHERE id = $1 AND user_id = $2', [id, userId])
  if (!sel) throw notFound('Selected opportunity')
  if (sel.kind === 'job') {
    const job = await one<JobRow>(deps.db, 'SELECT * FROM job_opportunities WHERE id = $1 AND user_id = $2', [sel.job_opportunity_id, userId])
    if (!job) throw notFound('Opportunity')
    job.title = plainTitle(job.title)
    return { sel, kind: 'job' as const, job, business: null, advantageId: job.advantage_id, title: job.title }
  }
  const business = await one<BusinessRow>(deps.db, 'SELECT * FROM business_opportunities WHERE id = $1 AND user_id = $2', [sel.business_opportunity_id, userId])
  if (!business) throw notFound('Opportunity')
  return { sel, kind: 'business' as const, job: null, business, advantageId: business.advantage_id, title: business.title }
}

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/opportunities/match', async (req) => {
    const body = parse(MatchBody, req.body)
    const userId = req.user!.id
    const adv = await loadAdvantage(deps.db, userId, body.advantageId)
    const [jobs, biz] = await Promise.all([
      many<JobRow>(deps.db, 'SELECT * FROM job_opportunities WHERE user_id = $1 AND advantage_id = $2 ORDER BY created_at DESC LIMIT 100', [userId, adv.id]),
      many<BusinessRow>(deps.db, 'SELECT * FROM business_opportunities WHERE user_id = $1 AND advantage_id = $2 ORDER BY created_at DESC LIMIT 100', [userId, adv.id]),
    ])
    if (!jobs.length && !biz.length) throw new AppError('PRECONDITION_FAILED', 'Discover jobs or business ideas first.')
    const advWords = words(`${adv.statement} ${adv.explanation}`)

    // Transparent scoring: every point is explained in `breakdown`.
    const scored = [
      ...jobs.map((j) => {
        const fit = Math.min(4, overlap(advWords, words(`${j.title} ${j.why_fit ?? ''} ${j.description ?? ''}`)))
        const breakdown = { advantageOverlap: fit, liveListing: j.source_type === 'verified_listing' ? 3 : 0, hasSalary: j.salary ? 1 : 0 }
        return { opportunity: toJobDto(j), score: breakdown.advantageOverlap + breakdown.liveListing + breakdown.hasSalary, breakdown }
      }),
      ...biz.map((b) => {
        const fit = Math.min(4, overlap(advWords, words(`${b.title} ${b.why_fit ?? ''} ${b.problem}`)))
        const breakdown = {
          advantageOverlap: fit,
          lowRisk: b.risk === 'Low' ? 2 : b.risk === 'Neutral' ? 1 : 0,
          evidence: Math.min(2, b.evidence.length),
          untestedAssumptions: -Math.min(2, Math.floor(b.assumptions.length / 3)),
        }
        return { opportunity: toBusinessDto(b), score: Object.values(breakdown).reduce((a, n) => a + n, 0), breakdown }
      }),
    ].sort((a, b) => b.score - a.score)

    return {
      data: { advantageId: adv.id, method: 'deterministic', note: 'Ranked by overlap with your unfair advantage, live-listing status, risk and evidence. No AI call was made.', matches: scored.slice(0, body.limit) },
      meta: { requestId: req.id },
    }
  })

  app.post('/opportunities/select', async (req, reply) => {
    const body = parse(SelectBody, req.body)
    const userId = req.user!.id
    await rateLimit(deps, `select:${userId}`, 30)
    const table = body.kind === 'job' ? 'job_opportunities' : 'business_opportunities'
    const target = await one<{ id: string }>(deps.db, `SELECT id FROM ${table} WHERE id = $1 AND user_id = $2`, [body.opportunityId, userId])
    if (!target) throw notFound('Opportunity')
    const count = await one<{ n: number }>(deps.db, 'SELECT count(*)::int AS n FROM selected_opportunities WHERE user_id = $1', [userId])
    const col = body.kind === 'job' ? 'job_opportunity_id' : 'business_opportunity_id'
    const existing = await one<SelectionRow>(deps.db, `SELECT * FROM selected_opportunities WHERE user_id = $1 AND ${col} = $2`, [userId, body.opportunityId])
    if (!existing && (count?.n ?? 0) >= MAX_SELECTIONS) throw new AppError('CONFLICT', `You can save up to ${MAX_SELECTIONS} opportunities. Remove one first.`)

    const row = existing
      ? await one<SelectionRow>(deps.db, 'UPDATE selected_opportunities SET rank = $1 WHERE id = $2 AND user_id = $3 RETURNING *', [body.rank, existing.id, userId])
      : await one<SelectionRow>(
          deps.db,
          `INSERT INTO selected_opportunities (user_id, kind, ${col}, rank) VALUES ($1,$2,$3,$4)
           ON CONFLICT DO NOTHING RETURNING *`,
          [userId, body.kind, body.opportunityId, body.rank],
        )
    const sel = row ?? (await one<SelectionRow>(deps.db, `SELECT * FROM selected_opportunities WHERE user_id = $1 AND ${col} = $2`, [userId, body.opportunityId]))
    await audit(deps, req, 'opportunity.select', { type: 'selected_opportunity', id: sel!.id }, { kind: body.kind, rank: body.rank })
    return reply.code(existing ? 200 : 201).send({ data: { id: sel!.id, kind: sel!.kind, opportunityId: body.opportunityId, rank: sel!.rank }, meta: { requestId: req.id } })
  })

  app.get('/opportunities/selected', async (req) => {
    const userId = req.user!.id
    const rows = await many<SelectionRow & { title: string }>(
      deps.db,
      `SELECT s.*, COALESCE(j.title, b.title) AS title FROM selected_opportunities s
       LEFT JOIN job_opportunities j ON j.id = s.job_opportunity_id AND j.user_id = s.user_id
       LEFT JOIN business_opportunities b ON b.id = s.business_opportunity_id AND b.user_id = s.user_id
       WHERE s.user_id = $1 ORDER BY s.rank, s.created_at`,
      [userId],
    )
    return {
      data: rows.map((r) => ({ id: r.id, kind: r.kind, opportunityId: r.job_opportunity_id ?? r.business_opportunity_id, title: plainTitle(r.title), rank: r.rank, createdAt: r.created_at })),
      meta: { requestId: req.id },
    }
  })

  app.delete<{ Params: { id: string } }>('/opportunities/selected/:id', async (req, reply) => {
    const id = parse(Uuid, req.params.id)
    const r = await deps.db.query('DELETE FROM selected_opportunities WHERE id = $1 AND user_id = $2', [id, req.user!.id])
    if (!r.rowCount) throw notFound('Selected opportunity')
    await audit(deps, req, 'opportunity.unselect', { type: 'selected_opportunity', id })
    return reply.code(204).send()
  })
}
