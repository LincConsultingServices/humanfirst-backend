// Stage 4 – Business discovery. Every claim is either evidence (cites a URL that search grounding
// actually returned) or an assumption. Uncited "evidence" is moved to assumptions.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { inventedQualifications, sourceUrlFor, splitEvidence } from '../ai/guards.js'
import { precheck } from '../ai/inputCheck.js'
import { BASE_RULES, HUMAN_EDGE, PROMPT_VERSION, SOFT_WORDS } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { many, tx } from '../db/client.js'
import { Location, locationText, parse, Regenerate, runStage, Uuid } from '../lib/http.js'
import { hashInput } from '../lib/util.js'
import { loadAdvantage, userWords } from './advantage.js'
import { loadFiveUs } from './fiveUs.js'

const LOCATION_FIELDS = { city: 'city', region: 'state or region', country: 'country' }
const LOCATION_ASK = 'Please type a real place name, for example “Houston”, “Texas”, “United States”.'

const Body = z.object({
  advantageId: Uuid.optional(),
  location: Location,
  constraints: z
    .object({ budget: z.string().trim().max(80).optional(), hoursPerWeek: z.number().int().min(1).max(80).optional(), notes: z.string().trim().max(1000).optional() })
    .default({}),
  /** The problems the person picked: when given, every idea solves one of them. */
  painPoints: z.array(z.string().trim().min(5).max(500)).max(3).default([]),
  count: z.number().int().min(5).max(10).default(5),
  regenerate: Regenerate,
})

const Opps = (count: number) => z.object({
  opportunities: z
    .array(
      z.object({
        title: z.string().min(3).max(140),
        problem: z.string().min(10).max(600),
        solution: z.string().min(10).max(600),
        audience: z.string().min(3).max(300),
        risk: z.enum(['Low', 'Neutral', 'High']),
        whyFit: z.string().min(10).max(500),
        assumptions: z.array(z.string().min(3).max(300)).max(6),
        evidence: z.array(z.object({ claim: z.string().min(3).max(300), source: z.string().max(2000) })).max(6),
        keywords: z.array(z.string().min(2).max(40)).min(3).max(6),
        firstStep: z.string().min(10).max(300),
      }),
    )
    // 5 for Station 3 (the person picks their top 3); up to 10 for their picked problems, where one or two fewer is better than an error
    .min(Math.max(5, count - 2))
    .max(count),
})

/** Words that show money changing hands: a price, a fee, spending, or a paid service. */
export const PAY_SIGNAL = /[$₹€£]\s?\d|\b\d[\d,.]*\s?(dollars|rupees|usd|inr)\b|\b(price[sd]?|pricing|fees?|charges?|charging|cost[s]?|pays?|paid|paying|spend[s]?|spent|spending|rates?|per (hour|month|session|class)|subscriptions?|retainers?|tuition|revenue|sales|sold|earn(s|ed)?|income)\b/i

/** Puts the evidence that shows people pay first, so "Why they'd pay" is real proof of paying. */
export function payFirst<T extends { claim: string }>(ev: T[]): T[] {
  return [...ev.filter((e) => PAY_SIGNAL.test(e.claim)), ...ev.filter((e) => !PAY_SIGNAL.test(e.claim))]
}

/**
 * Soft: asks for one rewrite when MOST ideas have evidence that never shows anyone paying. A rewrite redoes all
 * 5 ideas and doubles the wait, so one or two are let through: the screens show no "why they'd pay" for those.
 */
export function weakPayEvidence(opps: { title: string; evidence: { claim: string }[] }[]): string | null {
  const weak = opps.filter((o) => o.evidence.length && !o.evidence.some((e) => PAY_SIGNAL.test(e.claim)))
  if (weak.length * 2 <= opps.length) return null
  return `for ${weak.map((o) => `"${o.title}"`).join(', ')} the evidence does not show that people pay (prices, fees, spending or paid services). Use such a claim from the sources first, or move the claim to assumptions`
}

/** One price can only prove one idea: a fact already used for an earlier idea is dropped from the later ones. */
export function factsOnce<T extends { evidence: { claim: string; source: string }[] }>(opps: T[]): T[] {
  const used = new Set<string>()
  return opps.map((o) => ({
    ...o,
    evidence: o.evidence.filter((e) => {
      const price = e.claim.match(/[$₹€£]\s?\d[\d,.]*\d|[$₹€£]\s?\d/g)?.join('|')
      if (!price) return true
      const key = `${e.source}:${price}`
      return !used.has(key) && !!used.add(key)
    }),
  }))
}

export type BusinessRow = {
  id: string
  advantage_id: string
  title: string
  problem: string
  solution: string
  audience: string
  risk: 'Low' | 'Neutral' | 'High'
  why_fit: string | null
  assumptions: string[]
  evidence: { claim: string; url: string; title: string }[]
  keywords: string[] | null
  first_step: string | null
  model: string
  created_at: Date
}

export const toBusinessDto = (r: BusinessRow) => ({
  id: r.id,
  kind: 'business' as const,
  label: 'AI-generated idea',
  title: r.title,
  problem: r.problem,
  solution: r.solution,
  audience: r.audience,
  risk: r.risk,
  whyFit: r.why_fit,
  assumptions: r.assumptions,
  evidence: r.evidence,
  keywords: r.keywords ?? [],
  firstStep: r.first_step,
  evidenceNote: r.evidence.length ? 'Evidence items link to the web sources found during research.' : 'No web evidence was found; every point is an assumption to test.',
  advantageId: r.advantage_id,
  model: r.model,
  createdAt: r.created_at,
})

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/business/discover', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const adv = await loadAdvantage(deps.db, ctx.userId, body.advantageId)
      const five = await loadFiveUs(deps.db, ctx.userId, adv.five_us_response_id)
      precheck(body.location, LOCATION_FIELDS, LOCATION_ASK)
      precheck({ notes: body.constraints.notes, budget: body.constraints.budget }, { notes: 'notes', budget: 'budget' }, 'Please write them in real words, or leave them blank.')
      precheck(Object.fromEntries(body.painPoints.map((p, i) => [`problem_${i + 1}`, p])), Object.fromEntries(body.painPoints.map((_, i) => [`problem_${i + 1}`, `problem ${i + 1}`])), 'Please describe the problem in real words.')
      const where = locationText(body.location)
      const discoveryHash = hashInput({ adv: adv.id, where: where.toLowerCase(), constraints: body.constraints, painPoints: body.painPoints, count: body.count, v: PROMPT_VERSION })

      if (!body.regenerate) {
        const existing = await many<BusinessRow>(deps.db, 'SELECT * FROM business_opportunities WHERE user_id = $1 AND discovery_hash = $2 ORDER BY created_at', [ctx.userId, discoveryHash])
        if (existing.length) return { data: { opportunities: existing.map(toBusinessDto), sources: [] as unknown[] }, reused: true }
      }

      const words = userWords(five, adv)
      await ctx.beginAi()
      ctx.progress('researching_market')
      const research = await deps.gemini.research({
        ctx: ctx.ai,
        stage: 'business_research',
        system: 'You are a market researcher. Search the web and report concrete, current facts with where they came from. Do not guess numbers.',
        query: `Local problems, unmet needs and existing services in ${where} related to: ${body.painPoints.length ? body.painPoints.join('; ') : adv.statement}. Constraints: ${JSON.stringify(body.constraints)}. Report facts about demand, existing providers and prices: the 12 most useful facts, one short line each, prices first.`,
      })

      ctx.progress('generating_ideas', { sources: research.data.sources.length })
      const sourceList = research.data.sources.map((s, i) => `[${i + 1}] ${s.title}`).join('\n') || '(no sources found)'
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'business_ideas',
        tier: 'deep',
        thinking: 'low', // the visitor is waiting on screen; the checks below guard quality
        schema: Opps(body.count),
        looseSchema: body.count > 5, // Gemini refuses the size limits of a list this long; Zod still checks them
        system: `${BASE_RULES}
Propose EXACTLY ${body.count} different small business ideas this person is unusually well placed to start in their location. ${body.painPoints.length ? 'EVERY idea solves one of the problems the person picked (listed as PICKED PROBLEMS). Share the ideas out evenly over those problems.' : 'Each one solves a different real, everyday problem that people in this place, local businesses there, or people with a life like theirs face right now and would pay to fix.'}
- Build every idea from their unfair advantage: the people it names, the problem it names, and the skills and lived experience behind it. Each "problem" must be one the advantage makes them especially able to solve.
- Make them genuinely different: ${body.painPoints.length ? '' : 'different problems, or '}different groups of people, or different ways to help (teaching, a service, a small product, a community, a tool). Never two versions of the same idea.
- title: 2-6 everyday words that say what it is.
- problem: ONE sentence, 8-18 words, about the people and what goes wrong for them, not about the person.
- solution: ONE sentence, 8-20 words, starting with "I": what I do or make for them (they will read it aloud in their pitch).
- audience: who would pay, in 3-12 words.
- evidence: at most ${body.painPoints.length ? 1 : 2} claim(s) per idea, ONLY claims supported by the research notes and about THIS kind of help (never a price for a different service: a divorce fee says nothing about tutoring; then give no evidence), each with source = the NUMBER of that source in the numbered list (e.g. "3"). Use each fact for one idea only. If there is no source, it is not evidence.
  Put FIRST the claim that best shows people PAY for this kind of help: prices, fees, what people spend, or paid services that already exist. A statistic about population, workforce or how common a problem is does not show anyone pays: it may follow, but never first.
- keywords: 3-6 business keywords people would search for this offer (e.g. "cottage food pricing", "bookkeeping for home bakers").
- firstStep: ONE sentence of at most 22 words, starting with a verb: one concrete action they can do THIS WEEK with $0 to test the idea with real people (who, where, what to offer). Not a belief to check, an action.
- assumptions: everything else you believe but cannot cite (customer demand, pricing, willingness to pay…), at most 3 short ones.
- ${HUMAN_EDGE}
- whyFit: starts with the one U that makes them understand this problem better than most people, exactly as "U LOVE:", "U HELP:", "U LEARNED:", "U SURVIVED:" or "U WALKED:". Then ONE sentence, 8-20 words, speaking to them as "you": the thing from that U (or from their answers about it) that shows them this problem from the inside. Name the U the fact really comes from (a failed exam or being bullied is U SURVIVED, a school skill is U LEARNED). Keep the fact as they wrote it: do not join two facts into one. Use U SURVIVED or U WALKED for most ideas, with a different detail where possible. Never invent qualifications. ${SOFT_WORDS}`,
        prompt: `Unfair advantage: ${adv.statement}\n${adv.explanation}\n\nTheir own words:\n${words}\n\nLocation: ${where}\nConstraints: ${JSON.stringify(body.constraints)}${body.painPoints.length ? `\n\nPICKED PROBLEMS:\n${body.painPoints.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : ''}\n\n### Research notes\n${research.data.notes || '(none)'}\n\n### Sources\n${sourceList}`,
        check: (d) => {
          const titles = new Set(d.opportunities.map((o) => o.title.trim().toLowerCase()))
          if (titles.size < d.opportunities.length) return 'every idea must have a different title and be a different idea'
          return inventedQualifications(d.opportunities.map((o) => o.whyFit).join('\n'), words)
        },
        // Proof of paying is shown for the problems to pick from; once they are picked it is not worth a second wait.
        softCheck: (d) => (body.painPoints.length ? null : weakPayEvidence(d.opportunities)),
      })

      const rows = await tx(deps.db, async (c) => {
        await c.query('DELETE FROM business_opportunities WHERE user_id = $1 AND discovery_hash = $2 AND id NOT IN (SELECT business_opportunity_id FROM selected_opportunities WHERE user_id = $1 AND business_opportunity_id IS NOT NULL)', [ctx.userId, discoveryHash])
        const out: BusinessRow[] = []
        for (const o of factsOnce(r.data.opportunities)) {
          const { evidence, assumptions } = splitEvidence(o.evidence.map((e) => ({ claim: e.claim, sourceUrl: sourceUrlFor(e.source, research.data.sources) })), o.assumptions, research.data.sources)
          const ins = await c.query<BusinessRow>(
            `INSERT INTO business_opportunities (user_id, advantage_id, discovery_hash, title, problem, solution, audience, risk, why_fit, assumptions, evidence, keywords, first_step, model)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
            [ctx.userId, adv.id, discoveryHash, o.title, o.problem, o.solution, o.audience, o.risk, o.whyFit, JSON.stringify(assumptions), JSON.stringify(payFirst(evidence)), o.keywords, o.firstStep, r.model],
          )
          out.push(ins.rows[0])
        }
        return out
      })
      return { data: { opportunities: rows.map(toBusinessDto), sources: research.data.sources }, status: 201 }
    })
  })
}
