// Verified job listings come ONLY from a job-listings API. Nothing here is generated.
// Results are not personal (query + location), so they may be cached in Redis.
import type { Config } from '../config.js'
import type { AppRedis } from '../lib/redis.js'
import { sha256 } from '../lib/util.js'

export type Listing = {
  externalId: string
  title: string
  company: string | null
  location: string | null
  description: string | null
  url: string
  postedAt: string | null
  salary: { min: number | null; max: number | null; currency: string | null } | null
}

export interface JobsProvider {
  readonly name: string
  search(q: { what: string; where: string }, signal?: AbortSignal): Promise<Listing[]>
}

type AdzunaResult = {
  id?: string | number
  title?: string
  company?: { display_name?: string }
  location?: { display_name?: string }
  description?: string
  redirect_url?: string
  created?: string
  salary_min?: number
  salary_max?: number
}

const strip = (s?: string) => (s ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()

export class AdzunaProvider implements JobsProvider {
  readonly name = 'adzuna'
  constructor(
    private readonly config: Config,
    private readonly redis: AppRedis,
  ) {}

  async search(q: { what: string; where: string }, signal?: AbortSignal): Promise<Listing[]> {
    const what = q.what.trim().slice(0, 80)
    const where = q.where.trim().slice(0, 80)
    const cacheKey = `hfb:cache:jobs:adzuna:${sha256(`${this.config.ADZUNA_COUNTRY}|${what.toLowerCase()}|${where.toLowerCase()}`).slice(0, 40)}`
    if (this.config.JOBS_CACHE_TTL_S > 0) {
      const hit = await this.redis.get(cacheKey).catch(() => null)
      if (hit) return JSON.parse(hit) as Listing[]
    }
    const url = new URL(`${this.config.ADZUNA_BASE_URL}/jobs/${this.config.ADZUNA_COUNTRY}/search/1`)
    url.searchParams.set('app_id', this.config.ADZUNA_APP_ID ?? '')
    url.searchParams.set('app_key', this.config.ADZUNA_APP_KEY ?? '')
    url.searchParams.set('results_per_page', '5')
    url.searchParams.set('what', what)
    if (where) url.searchParams.set('where', where)
    url.searchParams.set('content-type', 'application/json')

    const timeout = AbortSignal.timeout(10_000)
    const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { accept: 'application/json' } })
    if (!res.ok) throw new Error(`jobs provider status ${res.status}`)
    const body = (await res.json()) as { results?: AdzunaResult[] }
    const out: Listing[] = []
    for (const r of body.results ?? []) {
      if (!r.id || !r.title || !r.redirect_url || !/^https:\/\//.test(r.redirect_url)) continue
      out.push({
        externalId: String(r.id),
        title: strip(r.title).slice(0, 200),
        company: strip(r.company?.display_name) || null,
        location: strip(r.location?.display_name) || null,
        description: strip(r.description).slice(0, 1000) || null,
        url: r.redirect_url,
        postedAt: r.created && !Number.isNaN(Date.parse(r.created)) ? new Date(r.created).toISOString() : null,
        salary: r.salary_min || r.salary_max ? { min: r.salary_min ?? null, max: r.salary_max ?? null, currency: null } : null,
      })
    }
    if (this.config.JOBS_CACHE_TTL_S > 0) await this.redis.set(cacheKey, JSON.stringify(out), 'EX', this.config.JOBS_CACHE_TTL_S).catch(() => {})
    return out
  }
}

export function createJobsProvider(config: Config, redis: AppRedis): JobsProvider | null {
  if (config.ADZUNA_APP_ID && config.ADZUNA_APP_KEY) return new AdzunaProvider(config, redis)
  return null
}
