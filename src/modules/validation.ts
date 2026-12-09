// Stage 7 – Validation.
// ai_assessment: model output, always labelled as such, evidence restricted to grounded sources.
// real_world_evidence: ONLY results the user records from real experiments. The status can move to
// real_world_validated / real_world_invalidated only by the user, and only with recorded evidence.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { inventedQualifications, splitEvidence } from '../ai/guards.js'
import { BASE_RULES, PROMPT_VERSION } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { one } from '../db/client.js'
import { AppError, notFound } from '../lib/errors.js'
import { audit, parse, rateLimit, Regenerate, runStage, Uuid } from '../lib/http.js'
import { hashInput } from '../lib/util.js'
import { loadAdvantage, userWords } from './advantage.js'
import { loadFiveUs } from './fiveUs.js'
import { loadSelection } from './opportunities.js'
import { latestPortfolio } from './portfolio.js'

const Body = z.object({ selectionId: Uuid, regenerate: Regenerate })
const EvidenceBody = z.object({
  experiment: z.string().trim().min(3).max(500),
  result: z.string().trim().min(3).max(2000),
  outcome: z.enum(['supports', 'contradicts', 'inconclusive']),
  metric: z.string().trim().max(200).optional(),
  occurredAt: z.iso.datetime().optional(),
  markStatus: z.enum(['real_world_validated', 'real_world_invalidated']).optional(),
})

const BUSINESS_CRITERIA = ['problem_severity', 'demand_signals', 'competition', 'founder_fit', 'feasibility', 'monetization'] as const
const JOB_CRITERIA = ['market_demand', 'skills_match', 'evidence_of_ability', 'differentiation', 'gaps_to_close', 'feasibility'] as const

const Assessment = z.object({
  summary: z.string().min(20).max(1200),
  scorecard: z
    .array(
      z.object({
        criterion: z.string().min(3).max(40),
        score: z.number().int().min(0).max(10),
        reason: z.string().min(5).max(500),
        evidence: z.array(z.object({ claim: z.string().min(3).max(300), sourceUrl: z.string().max(2000) })).max(4),
      }),
    )
    .length(6),
  keyRisks: z.array(z.object({ risk: z.string().min(3).max(300), severity: z.enum(['Low', 'Medium', 'High']), mitigation: z.string().min(3).max(400) })).min(1).max(6),
  assumptionsToTest: z.array(z.string().min(3).max(300)).min(1).max(8),
  experiments: z
    .array(z.object({ hypothesis: z.string().min(5).max(300), action: z.string().min(5).max(400), successSignal: z.string().min(3).max(300), effort: z.enum(['hours', 'days', 'weeks']) }))
    .min(2)
    .max(5),
  verdict: z.enum(['promising', 'needs_evidence', 'weak']),
})

type ValidationRow = {
  id: string
  selected_opportunity_id: string
  portfolio_id: string | null
  ai_assessment: Record<string, unknown>
  sources: { title: string; url: string }[]
  real_world_evidence: Record<string, unknown>[]
  status: string
  input_hash: string
  model: string
  created_at: Date
  updated_at: Date
}

const toDto = (r: ValidationRow) => ({
  id: r.id,
  selectionId: r.selected_opportunity_id,
  portfolioId: r.portfolio_id,
  status: r.status,
  aiAssessment: {
    type: 'ai_assessment' as const,
    disclaimer: 'This is an AI assessment based on your inputs and web research. It is not real-world validation. Run the experiments and record the results.',
    ...r.ai_assessment,
  },
  sources: r.sources,
  realWorldValidation: {
    type: 'real_world_evidence' as const,
    validated: r.status === 'real_world_validated',
    evidence: r.real_world_evidence,
  },
  model: r.model,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/validation/run', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const target = await loadSelection(deps, ctx.userId, body.selectionId)
      const adv = await loadAdvantage(deps.db, ctx.userId, target.advantageId)
      const five = await loadFiveUs(deps.db, ctx.userId, adv.five_us_response_id)
      const portfolio = await latestPortfolio(deps.db, ctx.userId, target.sel.id)
      const inputHash = hashInput({ sel: target.sel.id, adv: adv.id, portfolio: portfolio?.id ?? null, v: PROMPT_VERSION })

      if (!body.regenerate) {
        const existing = await one<ValidationRow>(deps.db, 'SELECT * FROM validation_results WHERE user_id = $1 AND selected_opportunity_id = $2 AND input_hash = $3 ORDER BY created_at DESC LIMIT 1', [ctx.userId, target.sel.id, inputHash])
        if (existing) return { data: toDto(existing), reused: true }
      }

      const words = userWords(five, adv)
      const criteria = target.kind === 'job' ? JOB_CRITERIA : BUSINESS_CRITERIA
      const subject =
        target.kind === 'job'
          ? `the role "${target.job!.title}"${target.job!.location ? ` in ${target.job!.location}` : ''}`
          : `the business idea "${target.business!.title}": ${target.business!.problem} → ${target.business!.solution} (for ${target.business!.audience})`

      await ctx.beginAi()
      ctx.progress('researching')
      const research = await deps.gemini.research({
        ctx: ctx.ai,
        stage: 'validation_research',
        system: 'You are a careful analyst. Search the web for current demand signals, competitors/alternatives, prices or salaries, and risks. Report facts with their sources; say when you found nothing.',
        query: `Assess ${subject}. Find: demand signals, existing competitors or alternatives, typical prices or salaries, and common failure reasons.`,
      })
      const sourceList = research.data.sources.map((s, i) => `[${i + 1}] ${s.url} — ${s.title}`).join('\n') || '(no sources found)'

      ctx.progress('assessing', { sources: research.data.sources.length })
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: target.kind === 'job' ? 'validation_job' : 'validation_business',
        tier: 'deep',
        schema: Assessment,
        system: `${BASE_RULES}
Produce an AI ASSESSMENT (not proof) of ${target.kind === 'job' ? 'how well this person fits and can win this role' : 'whether this business idea is worth testing'}.
scorecard: exactly these 6 criteria in this order: ${criteria.join(', ')}. Score 0-10 with a reason.
evidence: only claims backed by the research notes, sourceUrl copied EXACTLY from the source list. Unbacked beliefs go to assumptionsToTest.
experiments: cheap real-world tests the person can run to get REAL evidence.
verdict: promising / needs_evidence / weak. Never claim the idea is validated.`,
        prompt: `Subject: ${subject}\n\nUnfair advantage: ${adv.statement}\n\nTheir own words:\n${words}\n\n${portfolio ? `Portfolio draft:\n${JSON.stringify(portfolio.content).slice(0, 6000)}\n\n` : ''}### Research notes\n${research.data.notes || '(none)'}\n\n### Sources\n${sourceList}`,
        check: (d) => {
          const names = d.scorecard.map((x) => x.criterion)
          if (names.join(',') !== criteria.join(',')) return `scorecard criteria must be exactly: ${criteria.join(', ')}`
          return inventedQualifications(d.summary, words + '\n' + research.data.notes)
        },
      })

      const extraAssumptions: string[] = []
      const scorecard = r.data.scorecard.map((item) => {
        const { evidence, assumptions } = splitEvidence(item.evidence, [], research.data.sources)
        extraAssumptions.push(...assumptions)
        return { ...item, evidence }
      })
      const assessment = { ...r.data, scorecard, assumptionsToTest: [...r.data.assumptionsToTest, ...extraAssumptions].slice(0, 12), total: scorecard.reduce((a, x) => a + x.score, 0), maxTotal: 60 }

      const saved = await one<ValidationRow>(
        deps.db,
        `INSERT INTO validation_results (user_id, selected_opportunity_id, portfolio_id, ai_assessment, sources, input_hash, model, prompt_version, ai_usage_log_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [ctx.userId, target.sel.id, portfolio?.id ?? null, assessment, JSON.stringify(research.data.sources), inputHash, r.model, PROMPT_VERSION, r.usageLogId],
      )
      return { data: toDto(saved!), status: 201 }
    })
  })

  app.post<{ Params: { id: string } }>('/validation/:id/evidence', async (req) => {
    const id = parse(Uuid, req.params.id)
    const body = parse(EvidenceBody, req.body)
    const userId = req.user!.id
    await rateLimit(deps, `evidence:${userId}`, 30)
    const row = await one<ValidationRow>(deps.db, 'SELECT * FROM validation_results WHERE id = $1 AND user_id = $2', [id, userId])
    if (!row) throw notFound('Validation')
    if (row.real_world_evidence.length >= 50) throw new AppError('CONFLICT', 'Evidence limit reached for this validation.')
    const entry = { experiment: body.experiment, result: body.result, outcome: body.outcome, metric: body.metric ?? null, occurredAt: body.occurredAt ?? null, recordedAt: new Date().toISOString(), recordedBy: 'user' }
    const status = body.markStatus ?? 'real_world_in_progress'
    const saved = await one<ValidationRow>(
      deps.db,
      `UPDATE validation_results SET real_world_evidence = real_world_evidence || $1::jsonb, status = $2 WHERE id = $3 AND user_id = $4 RETURNING *`,
      [JSON.stringify([entry]), status, id, userId],
    )
    await audit(deps, req, 'validation.evidence_recorded', { type: 'validation_result', id }, { outcome: body.outcome, status })
    return { data: toDto(saved!), meta: { requestId: req.id } }
  })

  app.get<{ Params: { id: string } }>('/validation/:id', async (req) => {
    const id = parse(Uuid, req.params.id)
    const row = await one<ValidationRow>(deps.db, 'SELECT * FROM validation_results WHERE id = $1 AND user_id = $2', [id, req.user!.id])
    if (!row) throw notFound('Validation')
    return { data: toDto(row), meta: { requestId: req.id } }
  })
}
