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
const PRIVATE = /\b(money stress|stress at home|financial (stress|struggle|hardship|problem)s?|debt|poverty|mental health|divorce|abuse|immigration status)\b/i
const VAGUE = /^(engineering|learning skills?|hard[- ]?working|passionate|team player|quick learner|real world problems?)$/i

/** Resume-quality problems in a job portfolio (soft: asks for one rewrite, never blocks). */
export function weakPortfolio(d: { summary: string; advantagePoints: string[]; atsKeywords: string[] }): string | null {
  const priv = `${d.summary}\n${d.advantagePoints.join('\n')}`.match(PRIVATE)
  if (priv) return `do not put private hardships like "${priv[0]}" in a resume; mention lived experience once, positively, without details`
  if (/^\s*I\b/.test(d.summary)) return 'write the summary in resume voice: no "I", start with the role or a strength'
  const vague = d.atsKeywords.filter((k) => VAGUE.test(k.trim()))
  if (vague.length) return `replace vague keywords (${vague.join(', ')}) with specific skills recruiters search for in this role`
  if (d.atsKeywords.length < 6) return 'give 8-12 specific ATS keywords for this role'
  return null
}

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
        thinking: 'low' as const, // the visitor is waiting on screen; the checks below guard quality
        prompt: `Unfair advantage: ${adv.statement}\n${adv.explanation}\n\nTheir own words (the ONLY facts about them):\n${words}\n\n### Target\n${oppText}`,
      }
      const r =
        target.kind === 'job'
          ? await deps.gemini.generateJson({
              ...common,
              stage: 'portfolio_job',
              schema: JobPortfolio,
              system: `${BASE_RULES}
Write an ATS-friendly starter portfolio (a resume a recruiter for THIS role would want to read). Everything is aimed at the target role; the unfair advantage is the reason this person fits it.
- headline: "<Role> | <2-3 core skills from their words> | <who they help>", e.g. "Technical Tutor | Java & Python | Helping first-generation engineering students".
- summary: 3 sentences, 50-90 words, professional resume voice (no "I"; start with the role or a strength):
  1. The role and their core skills, in their own words.
  2. Who they help and the result they bring: their unfair advantage turned into value for an employer.
  3. One short phrase of lived experience as a strength (e.g. "a first-generation graduate who knows the pressure these students face").
  Never list hardships or private details (money or family stress, debt, health, immigration, moving homes). Mention the lived experience once, positively, without the painful details.
- advantagePoints: 3-5 resume bullets, each starting with an action verb, each tying a skill or experience they described to what this role needs.
- atsKeywords: 8-12 specific keywords recruiters search for in this role (languages, tools, methods, duties) that they can honestly back up from their words. Use the standard spelling (e.g. "Java", "Python", "Debugging", "Code Review", "Student Mentoring"). Never vague words like "Engineering", "Learning Skills", "Hard-working", "Passionate".
- projects: 1-3 small projects for this role they can finish in under 30 days to PROVE they can do it (plans, not past work), aimed at the people in their unfair advantage.
- skillsToBuild: real gaps for this role (qualifications they lack may be named here only).
- Write proper capitals for names of places and languages.`,
              check: (d) => inventedQualifications([d.headline, d.summary, ...d.advantagePoints].join('\n'), words),
              softCheck: (d) => weakPortfolio(d),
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
