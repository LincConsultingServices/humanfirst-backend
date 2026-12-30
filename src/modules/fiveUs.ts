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
/** Painful things a follow-up question must not name back to the person. */
const HARSH = /\b(cancer|autis\w*|dyslexi\w*|adhd|disab\w*|deport\w*|abus\w*|suicid\w*|narcissis\w*|toxic|harmful|(fought|fights?|fighting))\b/i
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
List 3-8 strengths that are directly supported by their words. 
Then act as a kind career counselor who helps students see the hidden value in their own life, and write exactly 5 follow-up questions (followUpQuestions). They dig into U SURVIVED and U WALKED, and use the other U's to make them personal. Each answer will become one lesson in this person's unfair advantage, so each question must bring out ONE thing they learned to do that they may not see as special.
Think first (do not write this out): list every separate thing in U SURVIVED and U WALKED. What did each one make this person learn to do? Which of them helps with something in U HELP, U LEARNED or U LOVE?
The five questions, in this order, each about a DIFFERENT thing they wrote as far as there are enough:
1. U SURVIVED, people: how they treat other people now because of it. Keep it open: do not name the good thing they might do ("make others feel welcome").
2. U SURVIVED, standing alone: what they learned to do or decide by themselves because of it.
3. U SURVIVED + U HELP: what that hard time taught them that they use when people come to them for one thing in U HELP. Pick a hard time and a kind of help that need the same strength (being shy and helping nervous friends; a sick parent and calming a brother).
4. U WALKED, the hardest part: what was hardest in that part of their life, and what they did about it. Always ask both halves.
5. U WALKED, seen from inside: what they know or notice from that part of their life that people who have not lived it miss. Only when it is really the same activity as something in U LOVE, U HELP or U LEARNED, ask what it taught them about that (co-parenting a child and children's activities; weekends in a garage and fixing cars).
Never force a pair. A bus ride says nothing about baking, a newspaper round says nothing about coding, a lost match says nothing about carrying bags. When nothing truly belongs together, ask about the hard time or that part of their life alone, from a side the other questions do not cover.
How each question is written:
- 10-26 words and only ONE question mark. It may open with a short fact they wrote: "People ask you for help with problems at work. What did a hard relationship teach you that you use with them?"
- It names the real thing they wrote (the place, the person, the task), so it could not be sent to another student unchanged.
- It can be answered in one short sentence, straight away. Ask "What did you learn to do...", "What do you do now when...", "What did you do about...", "What do you notice...". Do not ask how it "changed the way you see" something, what "responsibility" means to them, or what "helped you keep going": students answer those with empty words.
- The five questions start in different ways and none could have the same answer as another.
- Every word is one a 15-year-old uses. Never use "shape", "influence", "navigate", "impact", "journey", "perspective", "adapt", "overcome".
- Be gentle. Name a hard time softly ("after losing your father", "when things were hard at home", "after a hard relationship", "when your mom was sick", "when reading was hard"), without naming an illness, disability, abuse, fights or deportation, and without words like "harmful", "toxic" or "narcissistic". Never ask them to describe the painful event itself, never ask why it happened, and never blame them. If they wrote that nothing hard happened, ask about small everyday challenges instead.
- Do not suggest the answer. Do not comment on what they went through ("that was hard", "that took patience") or praise them. Do not add facts they did not write, or ask about two different events at once.
${inputCheckRules(Object.keys(FIVE_U_FIELDS))}`,
        prompt: fiveUsBlock(input),
        softCheck: (d) => {
          const harsh = d.inputCheck.clear && d.followUpQuestions.join(' ').match(HARSH)
          if (harsh) return `follow-up questions must be gentle: do not say "${harsh[0]}", say it softly ("when things were hard at home", "after a hard relationship", "when your mom was sick")`
          const long = d.inputCheck.clear && d.followUpQuestions.find((q) => q.trim().split(/\s+/).length > 30)
          return long ? `follow-up questions must be short (10-26 words); this one is too long: "${long}"` : null
        },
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
