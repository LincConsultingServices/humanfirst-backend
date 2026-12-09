// Stage 8 – Final report, compiled ONLY from stored stage results.
// Gemini writes a short summary over those results; if AI is unavailable the report is still
// produced without it (and says so).
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { BASE_RULES } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { many, one } from '../db/client.js'
import { AppError, notFound } from '../lib/errors.js'
import { parse, Regenerate, runStage, Uuid } from '../lib/http.js'
import { hashInput } from '../lib/util.js'
import { toAdvantageDto, type AdvantageRow } from './advantage.js'
import { toBusinessDto, type BusinessRow } from './business.js'
import { toFiveUsDto, type FiveUsRow } from './fiveUs.js'
import { toJobDto, type JobRow } from './jobs.js'
import { toPortfolioDto, type PortfolioRow } from './portfolio.js'

const Body = z.object({ includeSummary: z.boolean().default(true), regenerate: Regenerate })
const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), cursor: z.string().max(200).optional() })
const Summary = z.object({ summary: z.string().min(20).max(1500), nextSteps: z.array(z.string().min(3).max(240)).min(3).max(7) })

type ReportRow = { id: string; version: number; content: Record<string, unknown>; source_ids: Record<string, unknown>; input_hash: string; model: string | null; created_at: Date }
const toDto = (r: ReportRow) => ({ id: r.id, version: r.version, content: r.content, sourceIds: r.source_ids, model: r.model, createdAt: r.created_at })

const encodeCursor = (r: { created_at: Date; id: string }) => Buffer.from(`${r.created_at.toISOString()}|${r.id}`).toString('base64url')
function decodeCursor(c: string) {
  const [at, id] = Buffer.from(c, 'base64url').toString('utf8').split('|')
  if (!at || !id || Number.isNaN(Date.parse(at)) || !z.string().uuid().safeParse(id).success) throw new AppError('VALIDATION_FAILED', 'Invalid cursor.')
  return { at, id }
}

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/reports/generate', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const uid = ctx.userId
      const adv = await one<AdvantageRow>(deps.db, 'SELECT * FROM unfair_advantages WHERE user_id = $1 AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1', [uid])
      if (!adv) throw new AppError('PRECONDITION_FAILED', 'Complete at least your Five U\'s and unfair advantage before generating a report.')
      const five = await one<FiveUsRow>(deps.db, 'SELECT * FROM five_us_responses WHERE id = $1 AND user_id = $2', [adv.five_us_response_id, uid])
      const selections = await many<{ id: string; kind: string; rank: number; job_opportunity_id: string | null; business_opportunity_id: string | null; updated_at: Date }>(
        deps.db, 'SELECT * FROM selected_opportunities WHERE user_id = $1 ORDER BY rank, created_at', [uid],
      )
      const jobIds = selections.map((s) => s.job_opportunity_id).filter(Boolean)
      const bizIds = selections.map((s) => s.business_opportunity_id).filter(Boolean)
      const [jobs, biz, portfolios, validations] = await Promise.all([
        jobIds.length ? many<JobRow>(deps.db, 'SELECT * FROM job_opportunities WHERE user_id = $1 AND id = ANY($2)', [uid, jobIds]) : [],
        bizIds.length ? many<BusinessRow>(deps.db, 'SELECT * FROM business_opportunities WHERE user_id = $1 AND id = ANY($2)', [uid, bizIds]) : [],
        many<PortfolioRow & { user_id: string }>(deps.db, 'SELECT DISTINCT ON (selected_opportunity_id) * FROM portfolios WHERE user_id = $1 ORDER BY selected_opportunity_id, version DESC', [uid]),
        many<{ id: string; selected_opportunity_id: string; status: string; ai_assessment: Record<string, unknown>; real_world_evidence: unknown[]; updated_at: Date }>(
          deps.db, 'SELECT DISTINCT ON (selected_opportunity_id) * FROM validation_results WHERE user_id = $1 ORDER BY selected_opportunity_id, created_at DESC', [uid],
        ),
      ])

      const sourceIds = {
        fiveUsResponseId: five?.id ?? null,
        advantageId: adv.id,
        selectionIds: selections.map((s) => s.id),
        portfolioIds: portfolios.map((p) => p.id),
        validationIds: validations.map((v) => `${v.id}:${v.updated_at.toISOString()}`),
      }
      const inputHash = hashInput({ sourceIds, ranks: selections.map((s) => [s.id, s.rank]), includeSummary: body.includeSummary })
      if (!body.regenerate) {
        const existing = await one<ReportRow>(deps.db, 'SELECT * FROM generated_reports WHERE user_id = $1 AND input_hash = $2 ORDER BY version DESC LIMIT 1', [uid, inputHash])
        if (existing) return { data: toDto(existing), reused: true }
      }

      const opportunities = selections.map((s) => {
        const opp = s.kind === 'job' ? jobs.find((j) => j.id === s.job_opportunity_id) : biz.find((b) => b.id === s.business_opportunity_id)
        const p = portfolios.find((x) => x.selected_opportunity_id === s.id)
        const v = validations.find((x) => x.selected_opportunity_id === s.id)
        return {
          selectionId: s.id,
          rank: s.rank,
          kind: s.kind,
          opportunity: opp ? (s.kind === 'job' ? toJobDto(opp as JobRow) : toBusinessDto(opp as BusinessRow)) : null,
          portfolio: p ? toPortfolioDto(p) : null,
          validation: v
            ? { id: v.id, status: v.status, aiAssessment: { type: 'ai_assessment', verdict: v.ai_assessment.verdict, total: v.ai_assessment.total, summary: v.ai_assessment.summary }, realWorldEvidenceCount: v.real_world_evidence.length }
            : null,
        }
      })

      let summary: z.infer<typeof Summary> | null = null
      let summaryNote: string | null = null
      let model: string | null = null
      let usageLogId: string | null = null
      if (body.includeSummary) {
        try {
          await ctx.beginAi()
          ctx.progress('summarizing')
          const r = await deps.gemini.generateJson({
            ctx: ctx.ai,
            stage: 'report_summary',
            tier: 'fast',
            schema: Summary,
            system: `${BASE_RULES}\nSummarize this person's Future Accelerator results in a short, encouraging, honest paragraph and 3-7 next steps. Use ONLY the data given. Do not call anything validated unless its status is real_world_validated.`,
            prompt: JSON.stringify({ advantage: adv.statement, opportunities: opportunities.map((o) => ({ kind: o.kind, title: o.opportunity?.title, verified: o.opportunity && 'verified' in o.opportunity ? o.opportunity.verified : undefined, validation: o.validation })) }).slice(0, 12_000),
          })
          summary = r.data
          model = r.model
          usageLogId = r.usageLogId
        } catch (e) {
          if (!(e instanceof AppError) || e.code === 'REQUEST_ABORTED') throw e
          await ctx.onFailure()
          summaryNote = `The AI summary is not available right now (${e.message}) — the rest of the report is complete.`
        }
      }

      const content = {
        title: 'HumanFirst Future Accelerator Report',
        generatedAt: new Date().toISOString(),
        labels: {
          aiGenerated: 'Sections marked AI were written by AI from your answers.',
          verified: 'Only job listings marked verified come from a live job board. Validation is AI assessment unless you recorded real-world evidence.',
        },
        summary: summary ? { ...summary, type: 'ai_generated' } : null,
        summaryNote,
        fiveUs: five ? toFiveUsDto(five) : null,
        unfairAdvantage: toAdvantageDto(adv),
        opportunities,
      }
      const saved = await one<ReportRow>(
        deps.db,
        `INSERT INTO generated_reports (user_id, version, content, source_ids, input_hash, model, ai_usage_log_id)
         VALUES ($1, COALESCE((SELECT max(version) FROM generated_reports WHERE user_id = $1), 0) + 1, $2,$3,$4,$5,$6) RETURNING *`,
        [uid, content, sourceIds, inputHash, model, usageLogId],
      )
      return { data: toDto(saved!), status: 201 }
    })
  })

  app.get('/reports', async (req) => {
    const q = parse(ListQuery, req.query)
    const params: unknown[] = [req.user!.id, q.limit + 1]
    let where = 'user_id = $1'
    if (q.cursor) {
      const c = decodeCursor(q.cursor)
      params.push(c.at, c.id)
      where += ' AND (created_at, id) < ($3::timestamptz, $4::uuid)'
    }
    const rows = await many<ReportRow>(deps.db, `SELECT id, version, content->>'title' AS title, created_at, model FROM generated_reports WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $2`, params)
    const page = rows.slice(0, q.limit)
    return {
      data: page.map((r) => ({ id: r.id, version: r.version, title: (r as unknown as { title: string }).title, model: r.model, createdAt: r.created_at })),
      meta: { requestId: req.id, nextCursor: rows.length > q.limit ? encodeCursor(page[page.length - 1]) : null },
    }
  })

  app.get<{ Params: { id: string } }>('/reports/:id', async (req) => {
    const id = parse(Uuid, req.params.id)
    const row = await one<ReportRow>(deps.db, 'SELECT * FROM generated_reports WHERE id = $1 AND user_id = $2', [id, req.user!.id])
    if (!row) throw notFound('Report')
    return { data: toDto(row), meta: { requestId: req.id } }
  })
}
