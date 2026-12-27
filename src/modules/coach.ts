// Coaching tools on top of the journey: improve an idea (Combine, $0 version, Skeptic) and the
// interview business plan (3 problems to pitch, then a one-page day-one plan).
// Results are returned, not stored: the website keeps them in the visitor's journey.
// Facts about the person come only from their own words (Five U's + follow-up answers).
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { inventedQualifications } from '../ai/guards.js'
import { BASE_RULES } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { AppError } from '../lib/errors.js'
import { parse, runStage } from '../lib/http.js'
import { loadAdvantage, userWords } from './advantage.js'
import { loadFiveUs } from './fiveUs.js'

const t = (max: number, min = 1) => z.string().trim().min(min).max(max)
const IdeaIn = z.object({ title: t(200), solution: t(600).optional(), audience: t(400).optional(), problem: t(600).optional() })
const JobIn = z.object({ title: t(200), solution: t(600).optional(), companies: z.array(t(200)).max(6).default([]) })
const Context = { painPoints: z.array(t(400)).max(5).default([]) }

const ImproveBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('combine'), ideas: z.array(IdeaIn).length(2), ...Context }),
  z.object({ action: z.literal('zero-budget'), ideas: z.array(IdeaIn).length(1), ...Context }),
  z.object({ action: z.literal('skeptic'), ideas: z.array(IdeaIn).max(1).default([]), job: JobIn.optional(), ...Context }),
])
const PlanOptionsBody = z.object({ job: JobIn })
const PlanBody = z.object({ job: JobIn, company: t(200), problem: t(600), solution: t(600) })

const s = (max: number, min = 2) => z.string().min(min).max(max)
const NewIdea = z.object({
  title: s(120),
  oneLiner: s(300),
  problem: s(400),
  solution: s(400),
  audience: s(300),
  keywords: z.array(s(40)).min(1).max(6),
  firstStep: s(300),
  risk: z.enum(['Low', 'Neutral', 'High']),
})
const Skeptic = z.object({ criticisms: z.array(z.object({ challenge: s(400), response: s(400) })).min(3).max(4) })
const PlanOptions = z.object({ options: z.array(z.object({ problem: s(400), solution: s(400) })).min(3).max(4) })
const Plan = z.object({
  headline: s(160),
  problem: s(600, 10),
  solution: s(700, 10),
  whyMe: s(600, 10),
  days30: s(400),
  days60: s(400),
  days90: s(400),
  measures: z.array(s(240)).min(3).max(4),
  resumeTitle: s(160),
  resumeBullets: z.array(s(300)).min(3).max(4),
})

const COACH = `${BASE_RULES}
You are the HumanFirst Future Accelerator coach. Many visitors are students: use simple, natural words, no hype or jargon.
Every output must be built from THIS person's own words and unfair advantage. Never invent skills, experiences, achievements, companies, vacancies, statistics, market sizes or customer evidence. A hypothesis is never proven demand.`

const ideaText = (i: z.infer<typeof IdeaIn>) =>
  [`"${i.title}"`, i.problem && `Problem: ${i.problem}`, i.solution && `Solution: ${i.solution}`, i.audience && `Audience: ${i.audience}`].filter(Boolean).join('. ')
const jobText = (j: z.infer<typeof JobIn>) =>
  [`Job title: ${j.title}`, j.solution && `What they bring: ${j.solution}`, j.companies.length ? `Target companies: ${j.companies.join(', ')}` : ''].filter(Boolean).join('\n')

export default async function routes(app: FastifyInstance, deps: Deps) {
  /** The person's grounded profile: their unfair advantage plus their own words. */
  async function profile(userId: string, painPoints: string[] = []) {
    const adv = await loadAdvantage(deps.db, userId)
    const five = await loadFiveUs(deps.db, userId, adv.five_us_response_id)
    const words = userWords(five, adv)
    const pains = painPoints.length ? `\n\nTheir top pain points:\n${painPoints.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : ''
    return { words, text: `Unfair advantage: ${adv.statement}\n\nTheir own words (the ONLY facts about them):\n${words}${pains}` }
  }

  app.post('/ideas/improve', async (req, reply) => {
    const body = parse(ImproveBody, req.body)
    type Improved = { idea?: z.infer<typeof NewIdea>; criticisms?: { challenge: string; response: string }[] }
    return runStage<Improved>(deps, req, reply, async (ctx) => {
      const p = await profile(ctx.userId, body.painPoints)
      await ctx.beginAi()
      ctx.progress('improving_idea', { action: body.action })
      if (body.action === 'skeptic') {
        const job = 'job' in body ? body.job : undefined
        if (!job && !body.ideas.length) throw parseError('Pick an idea or a job first.')
        const target = job ? `JOB CHOICE:\n${jobText(job)}` : `IDEA: ${ideaText(body.ideas[0])}`
        const r = await deps.gemini.generateJson({
          ctx: ctx.ai,
          stage: 'improve_skeptic',
          tier: 'fast',
          schema: Skeptic,
          system: `${COACH}\nAct as a tough investor and a tough hiring manager. Give exactly 3 harsh but fair criticisms of this ${job ? 'job choice' : 'idea'}, each ONE sentence of at most 20 words, with ONE sentence of at most 20 words on how to answer or fix it.`,
          prompt: `${p.text}\n\n${target}`,
        })
        return { data: { criticisms: r.data.criticisms.slice(0, 3) } }
      }
      const task =
        body.action === 'combine'
          ? `COMBINE: mix the idea ${ideaText(body.ideas[0])} with the customers of ${ideaText(body.ideas[1])} into ONE new business idea.`
          : `ZERO BUDGET: rewrite the idea ${ideaText(body.ideas[0])} so they can test it this weekend with $0.`
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: body.action === 'combine' ? 'improve_combine' : 'improve_zero_budget',
        tier: 'fast',
        schema: NewIdea,
        system: `${COACH}
Write one business idea.
- title: max 7 words. oneLiner: one sentence on what it is.
- solution: first person, starts with "I", max 22 words: the specific product or service for this audience and the one detail from their story that lets them build it.
- audience: who would pay, near them. firstStep: one concrete action this week with $0.
- risk: Low/Neutral/High for AI disruption: the more it needs human trust, physical presence, judgment, local knowledge or long-term relationships, the lower the risk.`,
        prompt: `${p.text}\n\n${task}`,
        check: (d) => inventedQualifications(d.solution, p.words),
      })
      return { data: { idea: r.data } }
    })
  })

  app.post('/plan/options', async (req, reply) => {
    const body = parse(PlanOptionsBody, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const p = await profile(ctx.userId)
      await ctx.beginAi()
      ctx.progress('plan_options')
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'plan_options',
        tier: 'fast',
        schema: PlanOptions,
        system: `${COACH}
The interview pitch: "If I apply as a ___ at ___, this is the problem I'll solve starting on day one."
Suggest exactly 3 different problems that companies hiring for this job commonly have and would pay someone in this job to fix (no invented statistics).
For each, one first-person sentence on how THIS person would solve it starting on day one, using their unfair advantage.`,
        prompt: `${p.text}\n\n${jobText(body.job)}`,
        check: (d) => inventedQualifications(d.options.map((o) => o.solution).join('\n'), p.words),
      })
      return { data: { options: r.data.options.slice(0, 3) } }
    })
  })

  app.post('/plan/generate', async (req, reply) => {
    const body = parse(PlanBody, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const p = await profile(ctx.userId)
      await ctx.beginAi()
      ctx.progress('writing_plan')
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'business_plan',
        tier: 'deep',
        thinking: 'low', // the visitor is waiting on screen
        schema: Plan,
        system: `${COACH}
Write a one-page day-one business plan they can add to their resume and bring to an interview. Be specific to the job and company type. Never invent facts about the company, numbers or results.
- headline: max 12 words. problem: 2 sentences for a hiring manager. solution: 2-3 sentences, first person.
- whyMe: 2 sentences, first person, only from their unfair advantage and own words.
- days30 / days60 / days90: what they do in each period, one or two sentences each.
- measures: 3 ways to measure success, without invented numbers or company facts.
- resumeTitle: a one-line project title for the Projects section of a resume.
- resumeBullets: 3 bullets starting with a strong verb; describe the plan, never claim results that have not happened.`,
        prompt: `${p.text}\n\n${jobText(body.job)}\nCompany: ${body.company}\nThe problem I'd pitch to solve in my interview: ${body.problem}\nMy solution: ${body.solution}`,
        check: (d) => inventedQualifications([d.whyMe, ...d.resumeBullets].join('\n'), p.words),
      })
      const plan = r.data
      return {
        data: {
          ...plan,
          measures: plan.measures.slice(0, 3),
          resumeBullets: plan.resumeBullets.slice(0, 3),
          interviewPitch: `If I apply as a ${body.job.title} at ${body.company}, this is the problem I'll solve starting on day one: ${body.problem.replace(/\.$/, '')}.`,
        },
      }
    })
  })
}

function parseError(message: string) {
  return new AppError('VALIDATION_FAILED', message)
}
