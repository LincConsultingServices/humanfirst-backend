// Business Idea Validator: an advisor conversation, then a full, versioned validation report.
// - The report is an AI ASSESSMENT. Facts count as verified only when they cite a URL that web
//   search actually returned; competitors are "found in research" only when the research names them.
// - Real-world results come only from the founder (PUT …/experiments/:id) and live in their own
//   table, never inside the AI report. A new report reads them as founder evidence.
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { enforce, InputCheck, inputCheckRules, precheck } from '../ai/inputCheck.js'
import { expandCitations } from '../ai/guards.js'
import { BASE_RULES, PROMPT_VERSION } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { many, one, type Queryable } from '../db/client.js'
import { AppError, notFound } from '../lib/errors.js'
import { audit, parse, rateLimit, runStage, type StageCtx, Uuid } from '../lib/http.js'
import { norm } from '../lib/util.js'
import { loadAdvantage, userWords } from './advantage.js'
import { loadFiveUs } from './fiveUs.js'

const MAX_MESSAGES = 60

const CreateBody = z.object({
  title: z.string().trim().min(3, 'Give your idea a short name').max(140),
  description: z.string().trim().min(10, 'Describe the idea in a sentence or two').max(2000),
  url: z.url().max(300).optional(),
  opportunityId: Uuid.optional(),
  location: z.string().trim().max(200).optional(),
})
const MessageBody = z.object({ content: z.string().trim().min(1).max(4000) })
const ReportBody = z.object({ title: z.string().trim().min(3).max(140).optional(), description: z.string().trim().min(10).max(2000).optional() })
const ExperimentBody = z.object({
  actualResult: z.string().trim().max(1500),
  meaning: z.string().trim().max(1500).optional(),
  nextAction: z.string().trim().max(1500).optional(),
})

export const SCORE_DIMENSIONS = [
  { key: 'fit', label: 'Problem–Solution Fit', weight: 10 },
  { key: 'pain', label: 'Customer Pain Point', weight: 10 },
  { key: 'demand', label: 'Market Demand', weight: 10 },
  { key: 'customer', label: 'Target Customer Clarity', weight: 10 },
  { key: 'competition', label: 'Competition and Differentiation', weight: 10 },
  { key: 'revenue', label: 'Revenue Model', weight: 10 },
  { key: 'feasibility', label: 'Technical and Operational Feasibility', weight: 10 },
  { key: 'acquisition', label: 'Customer Acquisition', weight: 10 },
  { key: 'risk', label: 'Business and AI Risks', weight: 10 },
  { key: 'readiness', label: 'Founder Readiness and Execution', weight: 10 },
] as const

export const recommend = (total: number) => (total >= 70 ? 'GO' : total >= 50 ? 'CONDITIONAL GO' : 'NO-GO')

const t = (max: number, min = 0) => z.string().min(min).max(max)
const list = (item: number, maxItems: number, minItems = 0) => z.array(t(item, 2)).min(minItems).max(maxItems)

const Advisor = z.object({ reply: t(2000, 1), inputCheck: InputCheck })
const IDEA_FIELDS = { title: 'idea name', description: 'idea description' }
const IDEA_ASK = 'Please describe your idea in real words: what you would sell, and to whom.'

const Report = z.object({
  summary: t(1500, 20),
  problem: t(1000, 5),
  idealCustomer: t(800, 3),
  demand: t(1500, 5),
  marketSize: z.object({ tam: t(400, 2), sam: t(400, 2), som: t(400, 2), assumptions: t(800) }),
  competitors: z.array(z.object({ name: t(120, 1), type: z.enum(['Direct', 'Indirect', 'Alternative']), notes: t(400), verified: z.boolean() })).max(10),
  marketGaps: list(300, 8),
  valueProposition: t(800, 5),
  businessModel: t(800, 3),
  revenue: t(800, 3),
  costs: t(800, 3),
  failureRisks: z.array(z.object({ risk: t(300, 3), why: t(500), severity: z.enum(['Low', 'Medium', 'High']), evidence: t(400), mitigation: t(500) })).min(1).max(8),
  successStrategies: list(400, 8),
  pivots: list(400, 6),
  scorecard: z.array(z.object({ key: t(40, 1), label: t(80), score: z.number(), reason: t(600), evidence: t(500), missing: t(400), improvement: t(400) })).max(12),
  recommendationReason: t(1200, 10),
  verifiedFacts: list(500, 12),
  assumptions: list(400, 12),
  missingInfo: list(400, 10),
  mvp: t(800, 3),
  requirements: list(240, 10),
  sevenDayPlan: list(300, 7),
  thirtyDayPlan: list(300, 6),
  interviewQuestions: list(300, 10),
  experiments: z.array(z.object({ experiment: t(200, 3), hypothesis: t(300, 3), audience: t(200), action: t(400, 3), expectedEvidence: t(300) })).min(1).max(8),
  nextSteps: list(300, 8),
})
type ReportT = z.infer<typeof Report>

const ADVISOR_RULES = `You are the HumanFirst Business Advisor inside the HumanFirst AI Business Idea Validator.
You are a critical business mentor, not a cheerleader. Your goal is to help the founder make a better decision before investing money, time or effort.
- Be honest and specific. Explain your reasoning.
- Ask ONE or TWO focused follow-up questions at a time when important information is missing (problem, who pays, current alternatives, differentiation, launch location, local vs national, founder skills/resources).
- Challenge assumptions; name the reasons the idea could fail and what would improve it.
- Never invent competitors, market sizes, customer evidence, statistics or sources. If you don't know, say so and say how to find out.
- Distinguish verified facts, estimates and assumptions.
- AI analysis cannot prove demand. Always point toward real-world tests (customer interviews, landing page, pre-orders, pilots).
- Never claim anything about the founder (experience, qualifications) that is not in their own words below.`

type Msg = { role: 'user' | 'assistant'; content: string }
type ValidationRow = {
  id: string
  user_id: string
  business_opportunity_id: string | null
  title: string
  description: string
  url: string | null
  location: string | null
  messages: Msg[]
  created_at: Date
  updated_at: Date
}
type ReportRow = { id: string; version: number; title: string; description: string; report: Record<string, unknown>; sources: { title: string; url: string }[]; model: string; created_at: Date }
type ResultRow = { experiment_id: string; actual_result: string; meaning: string | null; next_action: string | null; updated_at: Date }

const DISCLAIMER = 'This is an AI-assisted preliminary assessment based on your answers and web research. It is not proof of demand. Run the experiments and record what really happens.'

const opening = (v: Pick<ValidationRow, 'title' | 'description' | 'url'>) =>
  `I want to validate this business idea: "${v.title}". ${v.description}${v.url ? ` (Website: ${v.url})` : ''}`

async function detail(q: Queryable, v: ValidationRow) {
  const reports = await many<ReportRow>(q, 'SELECT id, version, title, description, report, sources, model, created_at FROM idea_validation_reports WHERE validation_id = $1 AND user_id = $2 ORDER BY version', [v.id, v.user_id])
  const results = await many<ResultRow>(q, 'SELECT experiment_id, actual_result, meaning, next_action, updated_at FROM idea_experiment_results WHERE validation_id = $1 AND user_id = $2 ORDER BY created_at', [v.id, v.user_id])
  return {
    id: v.id,
    opportunityId: v.business_opportunity_id,
    title: v.title,
    description: v.description,
    url: v.url,
    location: v.location,
    messages: v.messages,
    reports: reports.map((r) => ({
      id: r.id,
      version: r.version,
      title: r.title,
      description: r.description,
      aiAssessment: { type: 'ai_assessment' as const, disclaimer: DISCLAIMER, ...r.report },
      sources: r.sources,
      model: r.model,
      createdAt: r.created_at,
    })),
    realWorldResults: results.map((r) => ({ type: 'real_world_result' as const, experimentId: r.experiment_id, actualResult: r.actual_result, meaning: r.meaning, nextAction: r.next_action, recordedAt: r.updated_at })),
    createdAt: v.created_at,
    updatedAt: v.updated_at,
  }
}

async function load(q: Queryable, userId: string, id: string) {
  const v = await one<ValidationRow>(q, 'SELECT * FROM idea_validations WHERE id = $1 AND user_id = $2', [id, userId])
  if (!v) throw notFound('Validation')
  return v
}

/** The founder's own words and generated idea, when this user went through the journey. Optional: the validator also works standalone. */
async function founderContext(deps: Deps, v: ValidationRow) {
  const parts: string[] = []
  let words = ''
  try {
    const adv = await loadAdvantage(deps.db, v.user_id)
    const five = await loadFiveUs(deps.db, v.user_id, adv.five_us_response_id)
    words = userWords(five, adv)
    parts.push(`FOUNDER'S UNFAIR ADVANTAGE: ${adv.statement}`, `FOUNDER'S OWN WORDS:\n${words}`)
  } catch (e) {
    if (!(e instanceof AppError)) throw e
  }
  if (v.location) parts.push(`FOUNDER LOCATION: ${v.location}`)
  if (v.business_opportunity_id) {
    const o = await one<{ title: string; problem: string; solution: string; audience: string; assumptions: string[] }>(
      deps.db,
      'SELECT title, problem, solution, audience, assumptions FROM business_opportunities WHERE id = $1 AND user_id = $2',
      [v.business_opportunity_id, v.user_id],
    )
    if (o) parts.push(`ORIGINAL GENERATED IDEA: ${o.title}. Problem: ${o.problem} Solution: ${o.solution} Audience: ${o.audience}. Untested assumptions: ${o.assumptions.join('; ') || '(none)'}`)
  }
  const idea = `BUSINESS IDEA: ${v.title}\n${v.description}${v.url ? `\nExisting website/product: ${v.url}` : ''}`
  return [idea, ...parts].join('\n\n')
}

const transcript = (messages: Msg[]) => messages.map((m) => `${m.role === 'user' ? 'FOUNDER' : 'ADVISOR'}: ${m.content}`).join('\n')

export function normaliseScorecard(items: ReportT['scorecard']) {
  return SCORE_DIMENSIONS.map((d) => {
    const found = items.find((i) => i.key === d.key) ?? items.find((i) => i.label.toLowerCase().startsWith(d.label.toLowerCase().slice(0, 8)))
    return {
      ...d,
      score: Math.max(0, Math.min(d.weight, Math.round(Number.isFinite(found?.score) ? found!.score : 0))),
      reason: found?.reason || 'Not assessed.',
      evidence: found?.evidence ?? '',
      missing: found?.missing ?? '',
      improvement: found?.improvement ?? '',
    }
  })
}

/**
 * Grounding rules applied after generation:
 * - a "verified fact" must contain a URL that search returned; otherwise it becomes an assumption;
 * - a competitor is "found in research" only if the research notes or a source title name it.
 */
export function groundReport(r: ReportT, research: { notes: string; sources: { title: string; url: string }[] }) {
  const urls = research.sources.map((s) => s.url)
  const verifiedFacts: string[] = []
  const moved: string[] = []
  for (const f of r.verifiedFacts) (urls.some((u) => f.includes(u)) ? verifiedFacts : moved).push(f)
  const haystack = `${research.notes}\n${research.sources.map((s) => s.title).join('\n')}`.toLowerCase()
  const competitors = r.competitors.map((c) => ({ ...c, verified: c.verified && c.name.trim().length > 1 && haystack.includes(c.name.trim().toLowerCase()) }))
  return { verifiedFacts, competitors, assumptions: [...r.assumptions, ...moved.map((f) => `Unconfirmed: ${f}`)].slice(0, 16) }
}

const experimentId = () => `e_${randomBytes(6).toString('hex')}`

export default async function routes(app: FastifyInstance, deps: Deps) {
  /** One advisor turn appended to the conversation (reserves one AI request). */
  async function advise(ctx: StageCtx, v: ValidationRow, messages: Msg[], opts: { checkIdea?: boolean } = {}) {
    await ctx.beginAi()
    ctx.progress('advising')
    const context = await founderContext(deps, v)
    const r = await deps.gemini.generateJson({
      ctx: ctx.ai,
      stage: 'validator_advisor',
      tier: 'fast',
      schema: Advisor,
      system: `${ADVISOR_RULES}
Return { "reply": "…", "inputCheck": … }: reply under 180 words, plain text, short paragraphs or "-" bullets, no markdown headings.
If the founder's latest message is random letters or has no understandable meaning, do NOT give advice on it: say kindly that you couldn't understand it and ask them to say it again in their own words.
${opts.checkIdea ? inputCheckRules(Object.keys(IDEA_FIELDS)) + '\nCheck the idea title and description in the first message.' : 'inputCheck: always { "clear": true, "unclear": [] } (the idea was checked when it was created).'}`,
      prompt: `${context}\n\n---\nCONVERSATION SO FAR:\n${transcript(messages)}\n\nWrite the ADVISOR's next reply.`,
    })
    if (opts.checkIdea) enforce(r.data.inputCheck, IDEA_FIELDS, IDEA_ASK)
    return [...messages, { role: 'assistant' as const, content: r.data.reply.trim() }]
  }

  async function save(v: ValidationRow, messages: Msg[], patch: { title?: string; description?: string } = {}) {
    const row = await one<ValidationRow>(
      deps.db,
      'UPDATE idea_validations SET messages = $1, title = COALESCE($2, title), description = COALESCE($3, description) WHERE id = $4 AND user_id = $5 RETURNING *',
      [JSON.stringify(messages), patch.title ?? null, patch.description ?? null, v.id, v.user_id],
    )
    return row!
  }

  app.post('/validator/ideas', async (req, reply) => {
    const body = parse(CreateBody, req.body)
    precheck({ title: body.title, description: body.description }, IDEA_FIELDS, IDEA_ASK)
    return runStage(deps, req, reply, async (ctx) => {
      if (body.opportunityId) {
        const o = await one(deps.db, 'SELECT id FROM business_opportunities WHERE id = $1 AND user_id = $2', [body.opportunityId, ctx.userId])
        if (!o) throw notFound('Business idea')
      }
      const count = await one<{ n: number }>(deps.db, 'SELECT count(*)::int AS n FROM idea_validations WHERE user_id = $1', [ctx.userId])
      if ((count?.n ?? 0) >= 100) throw new AppError('CONFLICT', 'You have reached the limit of 100 validated ideas.')
      const draft = { title: norm(body.title), description: body.description.trim(), url: body.url ?? null }
      const v = (await one<ValidationRow>(
        deps.db,
        `INSERT INTO idea_validations (user_id, business_opportunity_id, title, description, url, location, messages)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [ctx.userId, body.opportunityId ?? null, draft.title, draft.description, draft.url, body.location || null, JSON.stringify([{ role: 'user', content: opening(draft) }])],
      ))!
      try {
        const saved = await save(v, await advise(ctx, v, v.messages, { checkIdea: true }))
        await audit(deps, req, 'validator.created', { type: 'idea_validation', id: v.id })
        return { data: await detail(deps.db, saved), status: 201 }
      } catch (e) {
        await deps.db.query('DELETE FROM idea_validations WHERE id = $1 AND user_id = $2', [v.id, ctx.userId]) // no half-created validations
        throw e
      }
    })
  })

  app.get('/validator/ideas', async (req) => {
    const rows = await many<{ id: string; title: string; updated_at: Date; reports: number; latest_total: number | null }>(
      deps.db,
      `SELECT v.id, v.title, v.updated_at,
              (SELECT count(*)::int FROM idea_validation_reports r WHERE r.validation_id = v.id) AS reports,
              (SELECT (r.report->>'total')::int FROM idea_validation_reports r WHERE r.validation_id = v.id ORDER BY version DESC LIMIT 1) AS latest_total
       FROM idea_validations v WHERE v.user_id = $1 ORDER BY v.updated_at DESC LIMIT 100`,
      [req.user!.id],
    )
    return { data: rows.map((r) => ({ id: r.id, title: r.title, reports: r.reports, latestTotal: r.latest_total, updatedAt: r.updated_at })), meta: { requestId: req.id } }
  })

  app.get<{ Params: { id: string } }>('/validator/ideas/:id', async (req) => {
    const v = await load(deps.db, req.user!.id, parse(Uuid, req.params.id))
    return { data: await detail(deps.db, v), meta: { requestId: req.id } }
  })

  app.post<{ Params: { id: string } }>('/validator/ideas/:id/messages', async (req, reply) => {
    const id = parse(Uuid, req.params.id)
    const body = parse(MessageBody, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const v = await load(deps.db, ctx.userId, id)
      if (v.messages.length >= MAX_MESSAGES) throw new AppError('CONFLICT', 'This conversation is full. Generate your report, or start over.')
      const saved = await save(v, await advise(ctx, v, [...v.messages, { role: 'user', content: body.content }]))
      return { data: await detail(deps.db, saved) }
    })
  })

  app.post<{ Params: { id: string } }>('/validator/ideas/:id/regenerate', async (req, reply) => {
    const id = parse(Uuid, req.params.id)
    return runStage(deps, req, reply, async (ctx) => {
      const v = await load(deps.db, ctx.userId, id)
      const base = v.messages.at(-1)?.role === 'assistant' ? v.messages.slice(0, -1) : v.messages
      const saved = await save(v, await advise(ctx, v, base))
      return { data: await detail(deps.db, saved) }
    })
  })

  app.post<{ Params: { id: string } }>('/validator/ideas/:id/restart', async (req, reply) => {
    const id = parse(Uuid, req.params.id)
    return runStage(deps, req, reply, async (ctx) => {
      const v = await load(deps.db, ctx.userId, id)
      const saved = await save(v, await advise(ctx, v, [{ role: 'user', content: opening(v) }]))
      return { data: await detail(deps.db, saved) }
    })
  })

  app.post<{ Params: { id: string } }>('/validator/ideas/:id/report', async (req, reply) => {
    const id = parse(Uuid, req.params.id)
    const body = parse(ReportBody, req.body ?? {})
    precheck({ title: body.title, description: body.description }, IDEA_FIELDS, IDEA_ASK)
    return runStage(deps, req, reply, async (ctx) => {
      let v = await load(deps.db, ctx.userId, id)
      if (body.title || body.description) v = await save(v, v.messages, body)
      const context = await founderContext(deps, v)
      const prior = await one<ReportRow>(deps.db, 'SELECT id, version, title, description, report, sources, model, created_at FROM idea_validation_reports WHERE validation_id = $1 AND user_id = $2 ORDER BY version DESC LIMIT 1', [v.id, ctx.userId])
      const results = await many<ResultRow>(deps.db, "SELECT experiment_id, actual_result, meaning, next_action, updated_at FROM idea_experiment_results WHERE validation_id = $1 AND user_id = $2 AND actual_result <> ''", [v.id, ctx.userId])
      const priorExperiments = ((prior?.report.experiments as (ReportT['experiments'][number] & { id: string })[] | undefined) ?? []).filter((e) => results.some((r) => r.experiment_id === e.id))
      const founderEvidence = priorExperiments.map((e) => `- ${e.experiment}: ${results.find((r) => r.experiment_id === e.id)!.actual_result}`)

      await ctx.beginAi({ report: true })
      ctx.progress('researching')
      const research = await deps.gemini.research({
        ctx: ctx.ai,
        stage: 'validator_research',
        system: 'You are a market research analyst. Use web search to find current, reliable information. Report only what sources say, with the source for each fact. If you cannot find something, say "not found". Never estimate in place of a source.',
        query: `Research this business idea for ${v.location || "the founder's market"}:\n${v.title}\n${v.description}\n\nFind: (1) direct and indirect competitors or alternatives with their pricing/positioning, (2) evidence of demand (search trends, forums, reports), (3) any credible market-size figures with source and year, (4) regulatory or licensing issues. At most 15 facts, one short line each, naming the website after each fact.`,
      })
      const sourceList = research.data.sources.map((s, i) => `[${i + 1}] ${s.title}`).join('\n') || '(no sources found)'

      ctx.progress('writing_report', { sources: research.data.sources.length })
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'validator_report',
        tier: 'deep',
        schema: Report,
        looseSchema: true, // the report schema is too large for Gemini's constrained decoding with every limit
        thinking: 'low', // the founder is waiting on screen; scores and sources are normalised below
        maxOutputTokens: 16_000,
        timeoutMs: 150_000, // a full report is long; research (≤90 s) + this stays under the website's 300 s limit
        system: `${ADVISOR_RULES}\n${BASE_RULES}\nReturn the full structured Business Idea Validation Report.`,
        prompt: `${context}

ADVISOR CONVERSATION SO FAR:
${transcript(v.messages) || '(none)'}

WEB RESEARCH NOTES (${research.data.sources.length} sources, researched ${new Date().toISOString().slice(0, 10)}):
${research.data.notes || 'Research could not be completed. Treat ALL market facts as unverified and say so.'}

SOURCES:
${sourceList}
${founderEvidence.length ? `\nREAL-WORLD EXPERIMENT RESULTS FROM THE FOUNDER (weigh these above AI assumptions):\n${founderEvidence.join('\n')}` : ''}

Write the Business Idea Validation Report.
- verifiedFacts: ONLY facts that appear in the research notes, each ending with the NUMBER of its source in SOURCES in square brackets, e.g. [3]. Never write out links.
- competitors: verified=true only if the competitor appears in the research notes.
- marketSize: TAM/SAM/SOM only if supported by a sourced figure; otherwise write "Not enough reliable data" and explain how to estimate it.
- Every evidence field: name the research note (with its source number, e.g. [3]) or founder answer it comes from, in one short sentence; if there is none, write "Not yet validated".
- scorecard: one item per dimension using these keys and weights, score 0..weight: ${SCORE_DIMENSIONS.map((d) => `${d.key}=${d.label} (${d.weight})`).join('; ')}. Be strict: missing evidence lowers the score. Customer Pain Point = how painful, frequent and urgent the problem is for the customer, shown by what they already spend, lose or do to cope.
- failureRisks: the 4-6 most serious reasons this could fail.
- pivots: how to improve or redirect the idea if weak.
- experiments: 4-6 practical real-world validation experiments (interviews, landing page, waitlist, manual pilot, willingness-to-pay test, pre-orders).
- interviewQuestions: 6-8 non-leading customer interview questions.
- requirements: what they need to start (skills, tools, money, licences or permits, people), simple words.
- sevenDayPlan: 7 entries (Day 1 … Day 7). thirtyDayPlan: 4 entries (Week 1 … Week 4).
- recommendationReason: explain the overall verdict; it is an AI-assisted preliminary assessment, not proof of demand.`,
      })

      const cite = (x: string) => expandCitations(x, research.data.sources)
      r.data.verifiedFacts = r.data.verifiedFacts.map(cite)
      r.data.failureRisks = r.data.failureRisks.map((f) => ({ ...f, evidence: cite(f.evidence) }))
      r.data.scorecard = r.data.scorecard.map((d) => ({ ...d, reason: cite(d.reason), evidence: cite(d.evidence) }))
      const scorecard = normaliseScorecard(r.data.scorecard)
      const total = scorecard.reduce((a, b) => a + b.score, 0)
      const grounded = groundReport(r.data, research.data)
      const report = {
        ...r.data,
        ...grounded,
        scorecard,
        total,
        maxTotal: 100,
        recommendation: recommend(total),
        // experiments the founder already ran stay on the list, with the same ids, so their results stay attached
        experiments: [...priorExperiments, ...r.data.experiments.map((e) => ({ ...e, id: experimentId() }))],
        sources: research.data.sources,
        researchedAt: new Date().toISOString(),
      }
      await deps.db.query(
        `INSERT INTO idea_validation_reports (user_id, validation_id, version, title, description, report, sources, model, prompt_version, ai_usage_log_id)
         VALUES ($1,$2,COALESCE((SELECT max(version) FROM idea_validation_reports WHERE validation_id = $2), 0) + 1,$3,$4,$5,$6,$7,$8,$9)`,
        [ctx.userId, v.id, v.title, v.description, report, JSON.stringify(research.data.sources), r.model, PROMPT_VERSION, r.usageLogId],
      )
      await audit(deps, req, 'validator.report_generated', { type: 'idea_validation', id: v.id }, { total, recommendation: report.recommendation })
      return { data: await detail(deps.db, await load(deps.db, ctx.userId, v.id)), status: 201 }
    })
  })

  /** The founder records what really happened in an experiment. No AI involved. */
  app.put<{ Params: { id: string; experimentId: string } }>('/validator/ideas/:id/experiments/:experimentId', async (req) => {
    const userId = req.user!.id
    const id = parse(Uuid, req.params.id)
    const expId = parse(z.string().regex(/^[A-Za-z0-9_-]{1,20}$/), req.params.experimentId)
    const body = parse(ExperimentBody, req.body)
    await rateLimit(deps, `experiment:${userId}`, 30)
    const v = await load(deps.db, userId, id)
    const known = await one(
      deps.db,
      `SELECT 1 FROM idea_validation_reports WHERE validation_id = $1 AND user_id = $2 AND report->'experiments' @> $3::jsonb LIMIT 1`,
      [v.id, userId, JSON.stringify([{ id: expId }])],
    )
    if (!known) throw notFound('Experiment')
    await deps.db.query(
      `INSERT INTO idea_experiment_results (user_id, validation_id, experiment_id, actual_result, meaning, next_action)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (validation_id, experiment_id) DO UPDATE SET actual_result = EXCLUDED.actual_result, meaning = EXCLUDED.meaning, next_action = EXCLUDED.next_action`,
      [userId, v.id, expId, body.actualResult, body.meaning || null, body.nextAction || null],
    )
    await audit(deps, req, 'validator.experiment_recorded', { type: 'idea_validation', id: v.id }, { experimentId: expId })
    return { data: await detail(deps.db, v), meta: { requestId: req.id } }
  })
}
