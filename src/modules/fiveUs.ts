// Stage 1 – Five U's analysis.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { BASE_RULES, fiveUsBlock, type FiveUs } from '../ai/prompts.js'
import { keepRealQuotes } from '../ai/guards.js'
import { enforce, InputCheck, inputCheckRules, precheckAll } from '../ai/inputCheck.js'
import type { Deps } from '../deps.js'
import { one, type Queryable } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { parse, Regenerate, runStage } from '../lib/http.js'
import { hashInput, norm } from '../lib/util.js'

const answer = (label: string) => z.string().trim().min(2, `Please answer ${label}`).max(1500)
export const FiveUsInput = z.object({
  love: answer('Love'),
  help: answer('Help'),
  learned: answer('Learned'),
  survived: answer('Survived'),
  walked: answer('Walked'),
})
const Body = FiveUsInput.extend({ regenerate: Regenerate })

const U = z.enum(['love', 'help', 'learned', 'survived', 'walked'])
export const FiveUsAnalysis = z.object({
  themes: z
    .array(z.object({ u: U, summary: z.string().min(5).max(400), quotes: z.array(z.string().max(200)).max(3) }))
    .length(5),
  strengths: z.array(z.string().min(2).max(160)).min(3).max(8),
  followUpQuestions: z.array(z.string().min(10).max(300)).length(5),
})
export type FiveUsAnalysisT = z.infer<typeof FiveUsAnalysis>
const FiveUsModel = FiveUsAnalysis.extend({ inputCheck: InputCheck })

export const FIVE_U_FIELDS = { love: '“Love” answer', help: '“Help” answer', learned: '“Learned” answer', survived: '“Survived” answer', walked: '“Walked” answer' }
const FIVE_U_ASK = 'Please use a few real words about you, for example “teaching kids to read” or “fixing bikes for neighbours”.'

export type FiveUsRow = FiveUs & {
  id: string
  user_id: string
  version: number
  input_hash: string
  analysis: FiveUsAnalysisT | null
  model: string | null
  created_at: Date
}

export const toFiveUsDto = (r: FiveUsRow) => ({
  id: r.id,
  version: r.version,
  answers: { love: r.love, help: r.help, learned: r.learned, survived: r.survived, walked: r.walked },
  analysis: r.analysis,
  model: r.model,
  createdAt: r.created_at,
})

export async function loadFiveUs(q: Queryable, userId: string, id?: string): Promise<FiveUsRow> {
  const row = id
    ? await one<FiveUsRow>(q, 'SELECT * FROM five_us_responses WHERE id = $1 AND user_id = $2', [id, userId])
    : await one<FiveUsRow>(q, 'SELECT * FROM five_us_responses WHERE user_id = $1 AND analysis IS NOT NULL ORDER BY version DESC LIMIT 1', [userId])
  if (!row) throw id ? new AppError('NOT_FOUND', "Five U's response not found.") : new AppError('PRECONDITION_FAILED', "Please complete your Five U's first.")
  return row
}

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/five-us/analyze', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const input: FiveUs = { love: norm(body.love), help: norm(body.help), learned: norm(body.learned), survived: norm(body.survived), walked: norm(body.walked) }
      const pre = precheckAll(input, FIVE_U_FIELDS, FIVE_U_ASK) // all-gibberish answers never reach the AI or the database
      const inputHash = hashInput(input)

      let row = await one<FiveUsRow>(deps.db, 'SELECT * FROM five_us_responses WHERE user_id = $1 AND input_hash = $2', [ctx.userId, inputHash])
      if (row?.analysis && !body.regenerate && !pre.length) return { data: toFiveUsDto(row), reused: true }

      if (!row) {
        row = await one<FiveUsRow>(
          deps.db,
          `INSERT INTO five_us_responses (user_id, version, love, help, learned, survived, walked, input_hash)
           VALUES ($1, COALESCE((SELECT max(version) FROM five_us_responses WHERE user_id = $1), 0) + 1, $2,$3,$4,$5,$6,$7)
           ON CONFLICT (user_id, input_hash) DO UPDATE SET updated_at = now()
           RETURNING *`,
          [ctx.userId, input.love, input.help, input.learned, input.survived, input.walked, inputHash],
        )
      }

      await ctx.beginAi()
      ctx.progress('analyzing')
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'five_us_analysis',
        tier: 'fast',
        schema: FiveUsModel,
        system: `${BASE_RULES}
Read the person's Five U's. For each U write a one-sentence summary and copy up to 3 short exact quotes from THEIR words (verbatim).
List 3-8 strengths that are directly supported by their words. Then write exactly 5 follow-up questions that would uncover their unfair advantage (specific, open, one idea each).
${inputCheckRules(Object.keys(FIVE_U_FIELDS))}`,
        prompt: fiveUsBlock(input),
        check: (d) => (!d.inputCheck.clear || new Set(d.themes.map((t) => t.u)).size === 5 ? null : 'themes must cover each of the five U keys exactly once'),
      })
      try {
        enforce(r.data.inputCheck, FIVE_U_FIELDS, FIVE_U_ASK, pre)
      } catch (e) {
        // answers the AI could not understand are not kept (only a never-analysed draft is removed)
        await deps.db.query('DELETE FROM five_us_responses WHERE id = $1 AND user_id = $2 AND analysis IS NULL', [row!.id, ctx.userId])
        throw e
      }
      const { inputCheck: _check, ...result } = r.data
      const analysis: FiveUsAnalysisT = {
        ...result,
        themes: result.themes.map((t) => ({ ...t, quotes: keepRealQuotes(t.quotes.map((quote) => ({ quote })), input[t.u]).map((x) => x.quote) })),
      }
      const saved = await one<FiveUsRow>(
        deps.db,
        'UPDATE five_us_responses SET analysis = $1, model = $2, ai_usage_log_id = $3 WHERE id = $4 AND user_id = $5 RETURNING *',
        [analysis, r.model, r.usageLogId, row!.id, ctx.userId],
      )
      return { data: toFiveUsDto(saved!), status: 201 }
    })
  })

  app.get('/five-us/latest', async (req) => {
    const row = await loadFiveUs(deps.db, req.user!.id)
    return { data: toFiveUsDto(row), meta: { requestId: req.id } }
  })
}
