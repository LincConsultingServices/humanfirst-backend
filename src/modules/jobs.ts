// Stage 3 – Job discovery.
// verified_listing rows come only from the configured job-listings API (real ids + URLs).
// ai_suggested_role rows are role ideas from Gemini: no company, no URL, clearly labelled.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { hasUrl, inventedQualifications } from '../ai/guards.js'
import { precheck } from '../ai/inputCheck.js'
import { BASE_RULES, HUMAN_EDGE, PROMPT_VERSION, SOFT_WORDS } from '../ai/prompts.js'
import type { Deps } from '../deps.js'
import { many, tx } from '../db/client.js'
import { Location, locationText, parse, Regenerate, runStage, Uuid } from '../lib/http.js'
import { hashInput, norm } from '../lib/util.js'
import { loadAdvantage, userWords } from './advantage.js'
import { loadFiveUs } from './fiveUs.js'

const LOCATION_FIELDS = { city: 'city', region: 'state or region', country: 'country' }
const LOCATION_ASK = 'Please type a real place name, for example “Houston”, “Texas”, “United States”.'

const Body = z.object({
  advantageId: Uuid.optional(),
  location: Location,
  keywords: z.array(z.string().trim().min(2).max(60)).max(5).default([]),
  /** The problems the person picked: when given, every job solves one of them. */
  painPoints: z.array(z.string().trim().min(5).max(500)).max(3).default([]),
  regenerate: Regenerate,
})

const Roles = z.object({
  roles: z
    .array(z.object({
        title: z.string().min(2).max(120),
        emerging: z.boolean(),
        whyFit: z.string().min(10).max(400),
        searchQuery: z.string().min(2).max(80),
        risk: z.enum(['Low', 'Neutral', 'High']),
        keywords: z.array(z.string().min(2).max(40)).max(5),
        firstStep: z.string().min(10).max(300),
        employerTypes: z.array(z.string().min(3).max(80)).min(2).max(4),
      }))
    .min(8)
    .max(10), // the person picks their top 5
})

export type JobRow = {
  id: string
  advantage_id: string
  source_type: 'verified_listing' | 'web_search_result' | 'ai_suggested_role'
  source_name: string | null
  source_url: string | null
  external_id: string | null
  title: string
  company: string | null
  location: string | null
  description: string | null
  why_fit: string | null
  ai_risk: 'Low' | 'Neutral' | 'High' | null
  keywords: string[] | null
  first_step: string | null
  employer_types: string[] | null
  salary: unknown
  posted_at: Date | null
  fetched_at: Date | null
  created_at: Date
}

/** A new kind of job title is stored as "Title (Emerging)"; every screen and later step gets the plain title. */
const EMERGING = ' (Emerging)'
export const plainTitle = (title: string) => (title.endsWith(EMERGING) ? title.slice(0, -EMERGING.length) : title)

export const toJobDto = (r: JobRow) => ({
  id: r.id,
  kind: 'job' as const,
  sourceType: r.source_type,
  verified: r.source_type === 'verified_listing',
  label: r.source_type === 'verified_listing' ? `Live listing from ${r.source_name}` : r.source_type === 'web_search_result' ? 'Web search result (not a confirmed vacancy)' : 'AI-suggested role (not a job listing)',
  sourceName: r.source_name,
  sourceUrl: r.source_url,
  title: plainTitle(r.title),
  emerging: r.title.endsWith(EMERGING),
  company: r.company,
  location: r.location,
  description: r.description,
  whyFit: r.why_fit,
  /** AI-disruption risk for AI-suggested roles; null for live listings (not rated). */
  risk: r.ai_risk,
  keywords: r.keywords ?? [],
  firstStep: r.first_step,
  /** Kinds of employers for an AI-suggested role (never named companies). */
  employerTypes: r.employer_types ?? [],
  salary: r.salary,
  postedAt: r.posted_at,
  fetchedAt: r.fetched_at,
  advantageId: r.advantage_id,
  createdAt: r.created_at,
})

function group(rows: JobRow[], provider: string | null, notice: string | null) {
  const dto = rows.map(toJobDto)
  return {
    verified: dto.filter((d) => d.verified),
    aiSuggested: dto.filter((d) => !d.verified),
    provider,
    notice,
  }
}

export default async function routes(app: FastifyInstance, deps: Deps) {
  app.post('/jobs/discover', async (req, reply) => {
    const body = parse(Body, req.body)
    return runStage(deps, req, reply, async (ctx) => {
      const adv = await loadAdvantage(deps.db, ctx.userId, body.advantageId)
      const five = await loadFiveUs(deps.db, ctx.userId, adv.five_us_response_id)
      precheck(body.location, LOCATION_FIELDS, LOCATION_ASK)
      precheck(Object.fromEntries(body.keywords.map((k, i) => [`keyword_${i}`, k])), Object.fromEntries(body.keywords.map((k, i) => [`keyword_${i}`, `keyword “${k}”`])), 'Please use real words for keywords, or leave them out.')
      precheck(Object.fromEntries(body.painPoints.map((p, i) => [`problem_${i + 1}`, p])), Object.fromEntries(body.painPoints.map((_, i) => [`problem_${i + 1}`, `problem ${i + 1}`])), 'Please describe the problem in real words.')
      const where = locationText(body.location)
      const keywords = body.keywords.map(norm)
      const provider = deps.jobs?.name ?? null
      const discoveryHash = hashInput({ adv: adv.id, where: where.toLowerCase(), keywords, painPoints: body.painPoints, provider, v: PROMPT_VERSION })

      if (!body.regenerate) {
        const existing = await many<JobRow>(deps.db, 'SELECT * FROM job_opportunities WHERE user_id = $1 AND discovery_hash = $2 ORDER BY source_type, created_at', [ctx.userId, discoveryHash])
        if (existing.length) return { data: group(existing, provider, null), reused: true }
      }

      const words = userWords(five, adv)
      await ctx.beginAi()
      ctx.progress('suggesting_roles')
      const r = await deps.gemini.generateJson({
        ctx: ctx.ai,
        stage: 'job_roles',
        tier: 'fast',
        schema: Roles,
        system: `${BASE_RULES}
Suggest EXACTLY 10 different job titles this person could realistically pursue, based on their unfair advantage and Five U's, for the location given.
These are ROLE IDEAS, not vacancies: never name a hiring company, never include a URL, never say a role is open.
title: a real title they can search on LinkedIn or Indeed. emerging: true only for a new kind of title that is still rare on job boards; at most 2 of the 10.
${body.painPoints.length ? 'EVERY job must let them work on one of the PICKED PROBLEMS; cover all of those problems across the 10 jobs.' : ''}
whyFit: ${body.painPoints.length ? 'the solution only they can bring. ONE sentence, 10-22 words, starting with "I": what they would do in this job about one picked problem, and the lesson or skill of theirs that lets them do it. It is a plan, so say "I would" or "I can", never that they already did this job.' : 'ONE sentence, 8-20 words, speaking to them as "you", naming one thing they said that fits this job.'} Use a different detail for different jobs where possible. ${SOFT_WORDS} searchQuery: 2-5 plain words a job board search would use.
${HUMAN_EDGE}
keywords: up to 5 resume keywords for the role that the person can back up from their own words.
firstStep: ONE sentence of at most 22 words, starting with a verb: one small portfolio project or action they can do this week, with no money, to show they can do this role.
employerTypes: 2-4 KINDS of employers that hire for this role in or near the location (e.g. "credit unions in Austin", "community nonprofits"). Kinds only, never a company name.`,
        prompt: `Unfair advantage: ${adv.statement}\n${adv.explanation}\n\nTheir own words:\n${words}\n\nLocation: ${where}\nKeywords they care about: ${keywords.join(', ') || '(none)'}${body.painPoints.length ? `\n\nPICKED PROBLEMS:\n${body.painPoints.map((p, i) => `${i + 1}. ${p}`).join('\n')}` : ''}`,
        check: (d) => {
          if (d.roles.some((x) => hasUrl(`${x.title} ${x.whyFit} ${x.searchQuery}`))) return 'do not include URLs'
          return inventedQualifications(d.roles.map((x) => `${x.whyFit}\n${x.firstStep}`).join('\n'), words)
        },
      })

      // Verified listings: only from the jobs API. A provider failure is reported, never papered over.
      let notice: string | null = null
      const listings: { role: string; l: Awaited<ReturnType<NonNullable<Deps['jobs']>['search']>>[number] }[] = []
      if (deps.jobs) {
        ctx.progress('searching_listings', { provider: deps.jobs.name })
        const seen = new Set<string>()
        const results = await Promise.allSettled(r.data.roles.slice(0, 4).map((role) => deps.jobs!.search({ what: role.searchQuery, where: [body.location.city, body.location.region].filter(Boolean).join(' ') }, ctx.signal)))
        results.forEach((res, i) => {
          if (res.status !== 'fulfilled') return
          for (const l of res.value) {
            if (seen.has(l.externalId)) continue
            seen.add(l.externalId)
            listings.push({ role: r.data.roles[i].title, l })
          }
        })
        const failed = results.filter((x) => x.status === 'rejected').length
        if (failed) {
          req.log.warn({ provider: deps.jobs.name, failed }, 'jobs provider search failed')
          notice = `Live job listings could not be fully loaded from ${deps.jobs.name} right now; role suggestions are shown.`
        } else if (!listings.length) notice = `No live listings were found on ${deps.jobs.name} for these roles in ${where}.`
      } else {
        notice = 'These are job ideas, not open vacancies.'
      }

      const rows = await tx(deps.db, async (c) => {
        await c.query('DELETE FROM job_opportunities WHERE user_id = $1 AND discovery_hash = $2 AND id NOT IN (SELECT job_opportunity_id FROM selected_opportunities WHERE user_id = $1 AND job_opportunity_id IS NOT NULL)', [ctx.userId, discoveryHash])
        const out: JobRow[] = []
        for (const role of r.data.roles) {
          const ins = await c.query<JobRow>(
            `INSERT INTO job_opportunities (user_id, advantage_id, discovery_hash, source_type, title, location, why_fit, ai_risk, keywords, first_step, employer_types)
             VALUES ($1,$2,$3,'ai_suggested_role',$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [ctx.userId, adv.id, discoveryHash, role.emerging ? `${plainTitle(role.title)}${EMERGING}` : plainTitle(role.title), where, role.whyFit, role.risk, role.keywords, role.firstStep, role.employerTypes],
          )
          out.push(ins.rows[0])
        }
        for (const { role, l } of listings) {
          const ins = await c.query<JobRow>(
            `INSERT INTO job_opportunities (user_id, advantage_id, discovery_hash, source_type, source_name, source_url, external_id, title, company, location, description, why_fit, salary, posted_at, fetched_at)
             VALUES ($1,$2,$3,'verified_listing',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now()) RETURNING *`,
            [ctx.userId, adv.id, discoveryHash, deps.jobs!.name, l.url, l.externalId, l.title, l.company, l.location, l.description, `Matches the suggested role "${role}".`, l.salary, l.postedAt],
          )
          out.push(ins.rows[0])
        }
        return out
      })
      return { data: group(rows, provider, notice), status: 201 }
    })
  })
}
