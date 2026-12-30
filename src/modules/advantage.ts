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

const GENERIC = /\b(combin(e|es|ing)\b|versatile|distress|unique perspective|distinct perspective|lived path|passionate|leverag|synerg|dynamic|grounded by)/i

/** "My unfair advantage is that I have learned to A, B, C, and D." → the lessons (A, B, C, D). */
export const LESSONS = /^my unfair advantage is that I have learned to /i
export const splitLessons = (statement: string) =>
  statement.trim().replace(LESSONS, '').replace(/\.$/, '').split(/,\s*(?:and\s+)?|\s+and\s+(?=[^,]*$)/i).map((x) => x.trim()).filter(Boolean)

/** They may read this sentence aloud, so hard things are said simply and without private details. */
const PRIVATE = /\$|₹|€|£|\b(dollars?|rupees?|bucks|cancer|autis\w*|disab\w*|depress\w*|deport\w*|immigra\w*|undocumented|abus\w*|suicid\w*|alcohol\w*|addict\w*|(fought|fights?|fighting))\b/i

/** Why a statement is not yet a meaningful advantage (wrong shape, generic words, wrong length), or null. */
export function weakAdvantage(statement: string, explanation: string): string | null {
  const st = statement.trim()
  if (!LESSONS.test(st)) return 'statement must start with "My unfair advantage is that I have learned to"'
  const generic = `${st}\n${explanation}`.match(GENERIC)
  if (generic) return `do not use generic wording such as "${generic[0]}": say the real lesson in plain words`
  const priv = st.match(PRIVATE)
  if (priv) return `they may read the statement to other people, so do not mention "${priv[0]}": say it simply, for example "when my family needed me", or use another moment`
  if (splitLessons(st).length < 2) return 'statement must join at least 2 lessons, each taken from a different answer'
  const count = (x: string) => x.split(/\s+/).filter(Boolean).length
  const n = count(st.replace(LESSONS, ''))
  if (n < 8 || n > 42) return `the lessons (after "I have learned to") must be 12-36 words in total (they have ${n})`
  if (!/^you\b/i.test(explanation.trim())) return 'explanation must be one sentence that starts with "You"'
  if (count(explanation) > 34) return `explanation must be one sentence of 12-26 words (it has ${count(explanation)})`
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
  statement: z.string().min(10).max(400),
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
Act as a career counselor who helps students see the hidden value in their own life. You are honest: the value must really be there in what they wrote.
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
6. Never use the words "customers", "clients" or "patients" unless they wrote them: say "people", or the person they named.
   Do not add small details they did not write, such as "without being asked", "every day", "quietly" or "on my own". Keep their own words for people, places and things: "hospital" stays "hospital".
7. Keep each fact where it belongs: do not join an age, place, person or reason from one answer to something in another answer.
8. If they wrote little, say less: a smaller true statement is better than a bigger invented one.

How to find it (do not write this out):
- Go through the follow-up answers one by one. For each, name the lesson in it: what did that hard time or that part of their life teach them to DO, or how did it teach them to treat people?
- Keep the lesson as they meant it. "I learned to see everyone the same" is "treat everyone equally". "I started going to networking sessions" is "build connections".
- If one answer holds two ideas that belong together, keep both: "I accept people but keep my limits" is "accept people as they are while keeping clear limits". Do not shorten a lesson until its meaning changes.
- Where their words also show what made it hard, you may keep that in a few words ("build connections despite limited resources"), but only if both parts are in the SAME answer.
- Blank, "no" or very short answers give no lesson: leave them out. If fewer than 2 lessons are left, take the others from what they did in U SURVIVED, U WALKED or U HELP.
- An answer that only tells what they did ("I made a chart of her pills") still has a lesson in it: say the ability it shows ("keep things organized when life gets hard").
- If two answers give the same lesson, say it once.

statement: ONE sentence in exactly this shape: "My unfair advantage is that I have learned to <lesson>, <lesson>, <lesson>, <lesson>, and <lesson>."
  One lesson for each follow-up answer that has one, in the order of the answers: 2 to 5 lessons.
  Each lesson is 3-10 words and starts with a verb (treat, trust, stay, build, respect). All lessons together: 12-36 words.
  Lessons are about how they act, decide and treat people. They are not a list of school subjects or job skills, and they do not retell the events.
  Do not use the word "because". Everyday words a high school student would say. No big claims and no buzzwords.
  They may read this sentence to other people, so never put these in the statement: the name of an illness or disability, a death, immigration or deportation, abuse, fights at home, prices or money amounts. Never make them sound like a victim.

explanation: their hidden strength. ONE sentence of 12-26 words that starts with "You". Say the one thing all the lessons have in common: what they do with hard experiences, and how it helps them with people or with the things they do in U HELP or U LEARNED. Like: "You turn <what they went through, said softly> into <what they do with it>". It must add something, not repeat the statement. Do not suggest jobs, careers or businesses. Never compare them with "most students" or "others".

Quality check before answering: Does every lesson come from something they actually wrote? Is any lesson your own idea of what they should have learned? (If yes, remove it.) Would they say "yes, that is me"? Would a 15-year-old understand every word?

Example of the shape (a DIFFERENT person; never copy its words or lessons):
  Follow-up answers: "I stopped waiting for people to pick me" / "I asked the same question until I got it" / "I wrote everything down" / "we had one computer so I planned my time" / "I learned my grandfather needs time to answer".
  Good statement: "My unfair advantage is that I have learned to make the first move, keep asking until I understand, write things down, plan my time around what I have, and wait patiently for people to answer."
  Good explanation: "You turn moments when you had very little help into simple habits that make other people feel heard."

Banned: "combining X with Y", and the words: versatile, unique perspective, lived path, distinct perspective, passionate, leverage, synergy, dynamic, journey, resilience, grounded by.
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
