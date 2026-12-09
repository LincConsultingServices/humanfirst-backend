// Stage 6 – Portfolio: a job variant (ATS-style) or a business variant (one-page venture brief).
// Claims about the person are checked against their own words.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { inventedQualifications } from '../ai/guards.js'
import { BASE_RULES, PROMPT_VERSION } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { one, type Queryable } from '../db/client.js'
import { notFound } from '../lib/errors.js'
import { parse, Regenerate, runStage, Uuid } from '../lib/http.js'
import { hashInput } from '../lib/util.js'
import { loadAdvantage, userWords } from './advantage.js'
import { loadFiveUs } from './fiveUs.js'
import { loadSelection } from './opportunities.js'

const Body = z.object({ selectionId: Uuid, regenerate: Regenerate })

const s = (max: number, min = 2) => z.string().min(min).max(max)
const JobPortfolio = z.object({
  headline: s(160),
  summary: s(900, 20),
  advantagePoints: z.array(s(300)).min(2).max(6),
  projects: z
    .array(z.object({ title: s(120), problem: s(400), build: s(500), steps: z.array(s(200)).min(2).max(6), shows: s(300) }))
    .min(1)
    .max(3),
  atsKeywords: z.array(s(40)).max(20),
  skillsToBuild: z.array(s(160)).max(8),
  thirtyDayPlan: z.array(s(240)).min(3).max(8),
})
const BusinessPortfolio = z.object({
  headline: s(160),
  oneLiner: s(240),
  problem: s(600, 10),
  solution: s(600, 10),
  customer: s(400),
  whyMe: s(700, 10),
  mvp: s(600, 10),
  firstCustomersPlan: z.array(s(240)).min(2).max(6),
  thirtyDayPlan: z.array(s(240)).min(3).max(8),
  risks: z.array(z.object({ risk: s(240), mitigation: s(300) })).min(1).max(5),
  skillsToBuild: z.array(s(160)).max(8),
})

export type PortfolioRow = {
  id: string
  selected_opportunity_id: string
  variant: 'job' | 'business'
  version: number
  content: Record<string, unknown>
  input_hash: string
  model: string
  created_at: Date
}
export const toPortfolioDto = (r: PortfolioRow) => ({
  id: r.id,
  selectionId: r.selected_opportunity_id,
  variant: r.variant,
  version: r.version,
  label: 'AI-generated draft. Review and edit before you share it.',
  content: r.content,
  model: r.model,
  createdAt: r.created_at,
})

export async function latestPortfolio(q: Queryable, userId: string, selectionId: string) {
  return one<PortfolioRow>(q, 'SELECT * FROM portfolios WHERE user_id = $1 AND selected_opportunity_id = $2 ORDER BY version DESC LIMIT 1', [userId, selectionId])
}

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/portfolio/generate', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const target = await loadSelection(deps, ctx.userId, body.selectionId)
      const adv = await loadAdvantage(deps.db, ctx.userId, target.advantageId)
      const five = await loadFiveUs(deps.db, ctx.userId, adv.five_us_response_id)
      const opp = target.job ?? target.business!
      const inputHash = hashInput({ sel: target.sel.id, opp: opp.id, adv: adv.id, v: PROMPT_VERSION })

      const latest = await latestPortfolio(deps.db, ctx.userId, target.sel.id)
      if (latest && latest.input_hash === inputHash && !body.regenerate) return { data: toPortfolioDto(latest), reused: true }

      const words = userWords(five, adv)
      const oppText =
        target.kind === 'job'
          ? `Job: ${target.job!.title}${target.job!.company ? ` at ${target.job!.company}` : ''} (${target.job!.source_type})\n${target.job!.description ?? target.job!.why_fit ?? ''}`
          : `Business idea: ${target.business!.title}\nProblem: ${target.business!.problem}\nSolution: ${target.business!.solution}\nAudience: ${target.business!.audience}\nAssumptions: ${target.business!.assumptions.join('; ')}`

      await ctx.beginAi()
      ctx.progress('writing_portfolio', { variant: target.kind })
      const common = {
        ctx: ctx.ai,
        tier: 'deep' as const,
        prompt: `Unfair advantage: ${adv.statement}\n${adv.explanation}\n\nTheir own words (the ONLY facts about them):\n${words}\n\n### Target\n${oppText}`,
      }
      const r =
        target.kind === 'job'
          ? await deps.gemini.generateJson({
              ...common,
              stage: 'portfolio_job',
              schema: JobPortfolio,
              system: `${BASE_RULES}
Write a starter portfolio for this job. headline/summary/advantagePoints describe the person using only their own words.
projects: 1-3 small projects they can build in under 30 days to PROVE they can do this job (these are plans, not past work).
atsKeywords: keywords from the target role they can honestly back up. skillsToBuild: real gaps (qualifications they lack may be named here only).`,
              check: (d) => inventedQualifications([d.headline, d.summary, ...d.advantagePoints].join('\n'), words),
            })
          : await deps.gemini.generateJson({
              ...common,
              stage: 'portfolio_business',
              schema: BusinessPortfolio,
              system: `${BASE_RULES}
Write a one-page venture brief for this idea. whyMe uses only their own words. mvp: the smallest thing they can launch with little or no money.
firstCustomersPlan: concrete steps to reach the first 10 customers. Clearly phrase market beliefs as assumptions.`,
              check: (d) => inventedQualifications([d.headline, d.whyMe].join('\n'), words),
            })

      const saved = await one<PortfolioRow>(
        deps.db,
        `INSERT INTO portfolios (user_id, selected_opportunity_id, variant, version, content, input_hash, model, prompt_version, ai_usage_log_id)
         VALUES ($1,$2,$3, COALESCE((SELECT max(version) FROM portfolios WHERE selected_opportunity_id = $2), 0) + 1, $4,$5,$6,$7,$8) RETURNING *`,
        [ctx.userId, target.sel.id, target.kind, r.data, inputHash, r.model, PROMPT_VERSION, r.usageLogId],
      )
      return { data: toPortfolioDto(saved!), status: 201 }
    })
  })

  app.get<{ Params: { id: string } }>('/portfolio/:id', async (req) => {
    const id = parse(Uuid, req.params.id)
    const row = await one<PortfolioRow>(deps.db, 'SELECT * FROM portfolios WHERE id = $1 AND user_id = $2', [id, req.user!.id])
    if (!row) throw notFound('Portfolio')
    return { data: toPortfolioDto(row), meta: { requestId: req.id } }
  })
}
