// Stage 2 – Unfair advantage. Grounded only in the person's own words; invented qualifications are rejected.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { inventedQualifications, keepRealQuotes } from '../ai/guards.js'
import { enforce, InputCheck, inputCheckRules, precheckAll } from '../ai/inputCheck.js'
import { BASE_RULES, fiveUsBlock, PROMPT_VERSION, sourceText } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { one, type Queryable } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import { parse, Regenerate, runStage, Uuid } from '../lib/http.js'
import { hashInput, norm } from '../lib/util.js'
import { loadFiveUs, type FiveUsRow } from './fiveUs.js'

const Body = z.object({
  fiveUsResponseId: Uuid.optional(),
  followUpAnswers: z.array(z.string().trim().max(1500)).max(5).default([]),
  regenerate: Regenerate,
})

const GENERIC = /\b(combin(e|es|ing)\b|versatile|unique perspective|distinct perspective|lived path|passionate|leverag|synerg|dynamic|grounded by)/i

/** Why a statement is not yet a meaningful advantage (a list of skills, generic words, wrong length), or null. */
export function weakAdvantage(statement: string, explanation: string): string | null {
  const st = statement.trim()
  if (!/^my unfair advantage is\b/i.test(st)) return 'statement must start with "My unfair advantage is"'
  const words = st.split(/\s+/).length
  if (words < 15 || words > 55) return `statement must be one sentence of 20-45 words (it has ${words})`
  const generic = `${st}\n${explanation}`.match(GENERIC)
  if (generic) return `do not use generic wording such as "${generic[0]}": say what they do, for whom, and why them`
  if (!/\b(for|to)\b/i.test(st)) return 'statement must name the specific people they help (use "for …")'
  if (!/\bbecause\b/i.test(st)) return 'statement must say why them, starting with "because"'
  return null
}

const FOLLOW_UP_ASK = 'Please answer in a few real words about yourself, or leave a question blank to skip it.'

const Advantage = z.object({
  statement: z.string().min(10).max(300),
  explanation: z.string().min(20).max(1500),
  grounding: z
    .array(z.object({ claim: z.string().min(3).max(300), source: z.enum(['love', 'help', 'learned', 'survived', 'walked', 'follow_up']), quote: z.string().min(3).max(300) }))
    .min(2)
    .max(6),
})

export type AdvantageRow = {
  id: string
  user_id: string
  five_us_response_id: string
  follow_up_answers: { question: string; answer: string }[]
  statement: string
  explanation: string
  grounding: { claim: string; source: string; quote: string }[]
  confirmed: boolean
  input_hash: string
  model: string
  created_at: Date
}

export const toAdvantageDto = (r: AdvantageRow) => ({
  id: r.id,
  fiveUsResponseId: r.five_us_response_id,
  statement: r.statement,
  explanation: r.explanation,
  grounding: r.grounding,
  followUpAnswers: r.follow_up_answers,
  model: r.model,
  createdAt: r.created_at,
})

export async function loadAdvantage(q: Queryable, userId: string, id?: string): Promise<AdvantageRow> {
  const row = id
    ? await one<AdvantageRow>(q, 'SELECT * FROM unfair_advantages WHERE id = $1 AND user_id = $2', [id, userId])
    : await one<AdvantageRow>(q, 'SELECT * FROM unfair_advantages WHERE user_id = $1 AND superseded_at IS NULL ORDER BY created_at DESC LIMIT 1', [userId])
  if (!row) throw id ? new AppError('NOT_FOUND', 'Unfair advantage not found.') : new AppError('PRECONDITION_FAILED', 'Please generate your unfair advantage first.')
  return row
}

/** The person's own words (Five U's + follow-up answers): the only allowed source of facts about them. */
export const userWords = (f: FiveUsRow, adv?: Pick<AdvantageRow, 'follow_up_answers'>) =>
  sourceText(f, (adv?.follow_up_answers ?? []).map((a) => a.answer))

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/advantage/generate', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const five = await loadFiveUs(deps.db, ctx.userId, body.fiveUsResponseId)
      if (!five.analysis) throw new AppError('PRECONDITION_FAILED', "Please analyze your Five U's first.")
      const questions = five.analysis.followUpQuestions
      const followUps = body.followUpAnswers
        .map((a, i) => ({ n: i + 1, question: questions[i] ?? `Question ${i + 1}`, answer: norm(a) }))
        .filter((x) => x.answer.length > 0)
      const stored = followUps.map(({ question, answer }) => ({ question, answer })) // what is saved and hashed (unchanged shape)
      const inputHash = hashInput({ five: five.input_hash, followUps: stored, v: PROMPT_VERSION })

      if (!body.regenerate) {
        const existing = await one<AdvantageRow>(deps.db, 'SELECT * FROM unfair_advantages WHERE user_id = $1 AND input_hash = $2 AND superseded_at IS NULL', [ctx.userId, inputHash])
        if (existing) return { data: toAdvantageDto(existing), reused: true }
      }

      const labels = Object.fromEntries(followUps.map((f) => [`answer_${f.n}`, `answer to question ${f.n}`]))
      const pre = precheckAll(Object.fromEntries(followUps.map((f) => [`answer_${f.n}`, f.answer])), labels, FOLLOW_UP_ASK)
      const words = sourceText(five, followUps.map((f) => f.answer))
      await ctx.beginAi()
      ctx.progress('generating_advantage')
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'unfair_advantage',
        tier: 'deep',
        schema: Advantage.extend({ inputCheck: InputCheck }),
        system: `${BASE_RULES}
Write the person's unfair advantage. It is NOT a list of their skills. It is the specific problem they can solve, for specific people, that few others could solve as well, because of the rare mix of what they love, can do, have learned, have survived and where they come from.

statement: ONE sentence, 20-45 words, starting "My unfair advantage is". It must answer three things:
  1. WHAT I can do for people (a concrete outcome, an action verb: "turning…", "helping…", "building…"),
  2. FOR WHOM (a group of people you could actually find and talk to, such as "first-generation college students", "small clinics", "immigrant-owned shops"; never a feeling like "people who feel stuck"). Draw it from who they help, what they survived and the communities they walked through; people who share their Survived/Walked story are often the best fit,
  3. BECAUSE (the 2-3 strongest threads from their Five U's that make them believable, ideally one from Survived or Walked, which others cannot copy).
  Shape: "My unfair advantage is [doing X] for [people with problem Y], because I [rare mix: skill + lived experience]."
  Pick the 2-3 threads that fit together best, and always include their strongest hard skill from Learned or Love (the thing they can build or make), because the rare PAIR of skills is usually the core of the advantage. Leave out the rest. Do NOT string all five U's together.

explanation: 3 short sentences, 50-110 words, speaking to them as "you":
  - who needs this and what they struggle with,
  - why YOU in particular (connect the skill to the lived experience; name the U's in plain words),
  - where it is valuable (the kinds of roles or small businesses it points to), as a possibility, not a promise.

Example of the shape (a DIFFERENT person; never copy its words or facts):
  Five U's: loves cooking; neighbours ask her to fill forms; self-taught bookkeeping; family shop nearly closed; grew up between Lagos and Houston.
  Good: "My unfair advantage is helping immigrant-owned food businesses keep their books and paperwork straight, because I do bookkeeping, I know their kitchens, and I watched my own family's shop nearly close."
  Bad: "My unfair advantage is combining cooking, bookkeeping and form-filling with the resilience of an immigrant."

Banned (they make it generic): "combining X with Y", lists of three or more skills joined by "and"/commas, and the words: versatile, unique perspective, lived path, distinct perspective, passionate, leverage, synergy, dynamic, journey, grounded by.
Use their own words for the facts; you may name the group of people they can help when it follows clearly from what they said.
- grounding: 2-6 items; each claim must quote their exact words (verbatim, copied) and name the U it came from ("follow_up" for follow-up answers).
Do not mention any degree, certificate, licence, employer or years of experience unless they wrote it.
${followUps.length ? inputCheckRules(Object.keys(labels)) + '\nCheck ONLY the follow-up answers (answer_N is the answer to question N); the Five U\'s were already checked.' : 'inputCheck: always { "clear": true, "unclear": [] }.'}`,
        prompt: `${fiveUsBlock(five)}\n\n### Follow-up answers\n${followUps.map((f) => `Question ${f.n}: ${f.question}\nanswer_${f.n}: ${f.answer}`).join('\n\n') || '(none)'}`,
        check: (d) => {
          if (!d.inputCheck.clear) return null
          const invented = inventedQualifications(`${d.statement}\n${d.explanation}\n${d.grounding.map((g) => g.claim).join('\n')}`, words)
          if (invented) return invented
          if (keepRealQuotes(d.grounding, words).length < 2) return 'grounding quotes must be copied word-for-word from the user text (at least 2)'
          return null
        },
        softCheck: (d) => (d.inputCheck.clear ? weakAdvantage(d.statement, d.explanation) : null),
      })
      enforce(r.data.inputCheck, labels, FOLLOW_UP_ASK, pre)
      const grounding = keepRealQuotes(r.data.grounding, words)

      const saved = await deps.db.connect().then(async (c) => {
        try {
          await c.query('BEGIN')
          await c.query('UPDATE unfair_advantages SET superseded_at = now() WHERE user_id = $1 AND input_hash = $2 AND superseded_at IS NULL', [ctx.userId, inputHash])
          const row = await one<AdvantageRow>(
            c,
            `INSERT INTO unfair_advantages (user_id, five_us_response_id, follow_up_answers, statement, explanation, grounding, input_hash, model, prompt_version, ai_usage_log_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [ctx.userId, five.id, JSON.stringify(stored), r.data.statement, r.data.explanation, JSON.stringify(grounding), inputHash, r.model, PROMPT_VERSION, r.usageLogId],
          )
          await c.query('COMMIT')
          return row!
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {})
          throw e
        } finally {
          c.release()
        }
      })
      return { data: toAdvantageDto(saved), status: 201 }
    })
  })

  app.get('/advantage/latest', async (req) => {
    return { data: toAdvantageDto(await loadAdvantage(deps.db, req.user!.id)), meta: { requestId: req.id } }
  })
}
