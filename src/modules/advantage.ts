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
  if (words < 15 || words > 42) return `statement must be one sentence of 18-35 words (it has ${words})`
  const generic = `${st}\n${explanation}`.match(GENERIC)
  if (generic) return `do not use generic wording such as "${generic[0]}": say what they do, for whom, and why them`
  if (!/\bbecause\b/i.test(st)) return 'statement must say why them, starting with "because"'
  return null
}

/** Things people often get credited with that they never said. Each is allowed only if their own words mention it. */
const CLAIMS: [RegExp, RegExp, string][] = [
  [/\bwebsites?\b|\bweb ?sites?\b/i, /\bweb/i, 'websites'],
  [/\bapps?\b|\bapplications?\b/i, /\bapps?\b|\bapplication/i, 'apps'],
  [/\b(organi[sz](e|ed|ing)|ran|hosted|host(ing)?) [a-z ]{0,20}events?\b|\bcollege events?\b/i, /\bevents?\b|\bfest\b|\bclub\b/i, 'organizing events'],
  [/\b(manag(e|ed|ing)|led|lead(ing)?) (a |the |my )?teams?\b|\bteam lead/i, /\bteam|\bcaptain|\blead/i, 'managing a team'],
  [/\bclients?\b|\bcustomers?\b/i, /\bclient|\bcustomer|\bfreelanc|\bsold|\bsell/i, 'clients or customers'],
  [/\bfreelanc/i, /\bfreelanc/i, 'freelancing'],
  [/\bstart-?up\b|\bfounded\b|\bmy (own )?business\b/i, /\bstart-?up|\bbusiness|\bfounded|\bshop\b/i, 'running a business'],
  [/\binternships?\b/i, /\bintern/i, 'an internship'],
  [/\bmentor(ed|ing)?\b/i, /\bmentor|\bteach|\btutor|\bexplain|\bhelp/i, 'mentoring'],
]
const TECH = /\b(next\.?js|react(\.?js)?|node(\.?js)?|angular|vue|django|flask|spring|typescript|javascript|java|python|c\+\+|c#|kotlin|swift|flutter|php|ruby|sql|mysql|mongodb|firebase|aws|azure|docker|kubernetes|tensorflow|pytorch|machine learning|\bai\b|html|css|figma|canva|photoshop|premiere|excel|power ?bi|tableau|arduino|raspberry pi|unity|blender|wordpress|shopify)\b/gi

/** A skill, technology or activity in the advantage that the person never mentioned, as a rewrite hint, or null. */
export function inventedClaims(output: string, source: string): string | null {
  const src = source.toLowerCase()
  const bad = new Set<string>()
  for (const [said, needs, name] of CLAIMS) if (said.test(output) && !needs.test(src)) bad.add(name)
  for (const m of output.matchAll(TECH)) {
    const t = m[0].toLowerCase()
    const bare = t.replace(/[^a-z0-9+#]/g, '')
    if (!src.includes(t) && !src.replace(/[^a-z0-9+#]/g, '').includes(bare)) bad.add(m[0])
  }
  if (!bad.size) return null
  return `it says things the user never wrote (${[...bad].slice(0, 5).join(', ')}). Remove them; use only skills, technologies and experiences from their own answers`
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
        thinking: 'low', // the visitor is waiting on screen; the honesty checks below guard quality
        schema: Advantage.extend({ inputCheck: InputCheck }),
        system: `${BASE_RULES}
Act as an honest career counselor helping a high school or college student see the real value already in their own life.
Your ONLY job here is to name their genuine unfair advantage from what they actually told you. No business ideas, no job titles, no career advice, no action plans, no motivational quotes.

The Five U's:
- U LOVE: what genuinely interests them.
- U HELP: how they already help other people.
- U LEARNED: skills and knowledge they have (their technical abilities live here).
- U SURVIVED: challenges, failures and struggles they have come through.
- U WALKED: their journey, responsibilities and the real world they grew up in.
The follow-up answers are their own answers to questions about U SURVIVED and U WALKED.

STRICT HONESTY RULES (most important):
1. Do not invent skills, experiences, achievements or activities they have not mentioned.
2. Do not assume they have built websites or apps, organized college events, managed teams, worked with clients or customers, freelanced, mentored or run a business unless their own words say so.
3. Do not name any technology, tool, programming language or framework (for example Next.js, React, Excel) unless it appears in their answers. Use their words for their skills ("I code in Python" only if they said Python).
4. Do not upgrade what they did: "helped a friend with homework" stays helping a friend, not "tutoring students".
5. Do not widen who they help or what they did. If they cared for one person (their mom, their brother), say that person; do not turn it into helping "people", "patients" or "families". Say what they did as something real, never as a service they offer.
6. If they wrote little, say less: a smaller true statement is better than a bigger invented one.

Think first (do not write this out):
- What do U SURVIVED and U WALKED (and the follow-ups) show they had to handle, carry or figure out that most students their age did not?
- What did they really DO for someone (U HELP, or a follow-up answer), and which skill or habit did it take? Start from that. Use a hobby from U LOVE or U LEARNED only if their own words show they used it that way; never join a hobby to their hard time yourself ("I bake to comfort people" is invented if they only said they like baking).
- How does the struggle make that skill stronger or different (patience, seeing a problem others miss, knowing what it feels like)?
- What makes their journey different from a typical student with the same skill?
- Which ONE real moment, habit or detail in their answers shows this best? Build the sentence around it. The best detail is usually in the follow-up answers.

statement: ONE simple sentence, 18-35 words, starting "My unfair advantage is". Use everyday words a high school student would say out loud. It must:
  - name what they can actually do for someone, using a real skill or habit from their answers, in natural grammar ("doing honest brake repairs", not "fixing oil changes"),
  - connect it to their real-life experience from U SURVIVED or U WALKED (always include one), shown through that one specific detail instead of a general word such as patience or resilience,
  - say why their journey makes them different, starting with "because".
  You may say who they can help only if it follows clearly from their own answers (for example people facing the same struggle they lived). No big claims, no buzzwords, no motivational phrases.
  They may read this sentence to other people, so speak of hard things with dignity: use only what it needs, and never put these in the statement: the name of an illness or disability, immigration or deportation, abuse, or money amounts. Say it simply instead ("when my mom was sick", "when my family needed me"). Never make them sound like a victim.

explanation: 2-3 short sentences, 40-90 words, speaking to them as "you". Explain briefly why this is their unfair advantage, pointing to the specific answers it came from (name the U's in plain words, for example "what you survived"), and what that experience taught them that most people do not learn. Do not suggest jobs, careers or businesses. Do not put other people down or claim they are better than others ("nobody can match", "most people rush").

Quality check before answering: Is every claim something they actually wrote? Did you add any tool, technology or activity they never mentioned? (If yes, remove it.) Does it use their U SURVIVED or U WALKED? Could it describe almost any student? (If yes, rewrite it with their own detail.) Would they be proud to say it out loud? Would a 15-year-old understand every word?

Example of the shape (a DIFFERENT person; never copy its words or facts):
  Five U's: loves cooking; neighbours ask her to fill forms; learned bookkeeping from YouTube; family shop nearly closed; translated for her parents at the bank since age 10.
  Good: "My unfair advantage is making money paperwork simple for families who find it confusing, because I learned bookkeeping myself and I have translated bank forms for my parents since I was ten."
  Bad (invents things and sounds generic): "My unfair advantage is combining bookkeeping and Excel dashboards with years of managing clients for my family's business."

Banned: "combining X with Y", lists of three or more skills joined by "and"/commas, and the words: versatile, unique perspective, lived path, distinct perspective, passionate, leverage, synergy, dynamic, journey, grounded by.
- grounding: 2-6 items; each claim must quote their exact words (verbatim, copied) and name the U it came from ("follow_up" for follow-up answers). At least one quote must come from "survived", "walked" or "follow_up", and at least one from "learned", "love" or "help".
Do not mention any degree, certificate, licence, employer or years of experience unless they wrote it.
${followUps.length ? inputCheckRules(Object.keys(labels)) + '\nCheck ONLY the follow-up answers (answer_N is the answer to question N); the Five U\'s were already checked.' : 'inputCheck: always { "clear": true, "unclear": [] }.'}`,
        prompt: `${fiveUsBlock(five)}\n\n### Follow-up answers\n${followUps.map((f) => `Question ${f.n}: ${f.question}\nanswer_${f.n}: ${f.answer}`).join('\n\n') || '(none)'}`,
        check: (d) => {
          if (!d.inputCheck.clear) return null
          const invented = inventedQualifications(`${d.statement}\n${d.explanation}\n${d.grounding.map((g) => g.claim).join('\n')}`, words)
          if (invented) return invented
          const claimed = inventedClaims(`${d.statement}\n${d.explanation}`, words)
          if (claimed) return claimed
          if (keepRealQuotes(d.grounding, words).length < 2) return 'grounding quotes must be copied word-for-word from the user text (at least 2)'
          return null
        },
        softCheck: (d) => {
          if (!d.inputCheck.clear) return null
          const weak = weakAdvantage(d.statement, d.explanation)
          if (weak) return weak
          const real = keepRealQuotes(d.grounding, words)
          if (!real.some((g) => ['survived', 'walked', 'follow_up'].includes(g.source)))
            return 'connect it to what they survived or the life they walked: quote at least one of those answers (or a follow-up answer) word-for-word'
          return null
        },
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
