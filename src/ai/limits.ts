// Cost and capacity controls for AI work:
//  - kill switch (env AI_KILL_SWITCH or Redis flag set by an admin)
//  - per-user daily request limit + daily/monthly token budgets (atomic Redis Lua)
//  - guests get smaller limits; everyone behind one IP address also shares a daily limit
//  - one daily spend and Google-search limit for the whole service
//  - global (cross-instance) concurrency semaphore + per-instance limiter
import { randomUUID } from 'node:crypto'
import type { Config } from '../config.js'
import { AppError } from '../lib/errors.js'
import type { Metrics } from '../lib/metrics.js'
import type { AppRedis } from '../lib/redis.js'
import { ipNetwork, pacificDay, sha256, secondsUntilNextUtcDay, secondsUntilNextUtcMonth, sleep, utcDay, utcMonth } from '../lib/util.js'

export const KILL_KEY = 'hfb:ai:kill'
const SEM_KEY = 'hfb:ai:sem'

/** Whose allowance an AI call uses. */
export type Budget = { id: string; tier: 'guest' | 'member'; ip: string | null }
const asBudget = (who: Budget | string): Budget => (typeof who === 'string' ? { id: who, tier: 'member', ip: null } : who)

/** Money and searches set aside for one Gemini call, in millionths of a dollar. */
export type SpendReservation = { costKey: string; searchKey: string; micro: number; searches: number; settled: boolean }
const NO_LIMIT = 1e15

export type QuotaReservation = {
  userId: string
  ipId: string | null
  requests: number
  tokens: number
  day: string
  month: string
  settled: boolean
}

export class AiLimits {
  private inFlight = 0
  private waiters: (() => void)[] = []

  constructor(
    private readonly redis: AppRedis,
    private readonly config: Config,
    private readonly metrics: Metrics,
  ) {}

  // ---------------------------------------------------------------- kill switch
  async killSwitchOn(): Promise<boolean> {
    if (this.config.AI_KILL_SWITCH) return true
    return (await this.redis.get(KILL_KEY)) === '1'
  }
  async setKillSwitch(on: boolean) {
    if (on) await this.redis.set(KILL_KEY, '1')
    else await this.redis.del(KILL_KEY)
  }
  async assertAiEnabled() {
    if (await this.killSwitchOn()) {
      this.metrics.quotaDenied.inc({ reason: 'kill_switch' })
      throw new AppError('AI_DISABLED', 'AI features are temporarily paused. Please try again later.', { retryAfterS: 300 })
    }
    if (!this.config.GEMINI_API_KEY) throw new AppError('AI_NOT_CONFIGURED', 'AI is not configured on this server.')
  }

  // ---------------------------------------------------------------- quotas
  private keys(userId: string, day: string, month: string) {
    return [`hfb:q:req:${userId}:${day}`, `hfb:q:tok:d:${userId}:${day}`, `hfb:q:tok:m:${userId}:${month}`] as const
  }

  private limitsFor(tier: Budget['tier']) {
    const c = this.config
    return tier === 'guest'
      ? { requests: c.QUOTA_GUEST_DAILY_REQUESTS, dayTokens: c.QUOTA_GUEST_DAILY_TOKENS, monthTokens: c.QUOTA_GUEST_MONTHLY_TOKENS, reports: c.QUOTA_GUEST_DAILY_REPORTS, ipRequests: c.QUOTA_GUEST_IP_DAILY_REQUESTS, ipTokens: c.QUOTA_GUEST_IP_DAILY_TOKENS }
      : { requests: c.QUOTA_DAILY_REQUESTS, dayTokens: c.QUOTA_DAILY_TOKENS, monthTokens: c.QUOTA_MONTHLY_TOKENS, reports: c.QUOTA_DAILY_REPORTS, ipRequests: c.QUOTA_IP_DAILY_REQUESTS, ipTokens: c.QUOTA_IP_DAILY_TOKENS }
  }

  /** Guests with no known address share one bucket, so leaving the address out gains nothing. */
  private ipBucket(b: Budget) {
    if (!b.ip) return b.tier === 'guest' ? 'ip:guest:unknown' : null
    return `ip:${b.tier}:${sha256(`hfb-ip:${ipNetwork(b.ip)}`).slice(0, 24)}`
  }

  /** Atomically reserve request count and/or estimated tokens. Throws QUOTA_EXCEEDED. */
  async reserve(who: Budget | string, requests: number, tokens: number): Promise<QuotaReservation> {
    const b = asBudget(who)
    const userId = b.id
    const lim = this.limitsFor(b.tier)
    const now = new Date()
    const day = utcDay(now)
    const month = utcMonth(now)
    const [k1, k2, k3] = this.keys(userId, day, month)
    const [ok, reason] = await this.redis.quotaReserve(
      k1, k2, k3, requests, tokens,
      lim.requests, lim.dayTokens, lim.monthTokens,
      secondsUntilNextUtcDay(now) + 3600, secondsUntilNextUtcMonth(now) + 3600,
    )
    if (Number(ok) !== 1) {
      this.metrics.quotaDenied.inc({ reason: String(reason) })
      const monthly = reason === 'monthly_tokens'
      throw new AppError(
        'QUOTA_EXCEEDED',
        `${monthly ? 'You have reached your monthly AI limit.' : 'You have reached your daily AI limit. It resets at midnight UTC.'}${b.tier === 'guest' ? ' Sign in for a higher limit.' : ''}`,
        { details: { limit: reason }, retryAfterS: monthly ? secondsUntilNextUtcMonth(now) : secondsUntilNextUtcDay(now) },
      )
    }
    const ipId = this.ipBucket(b)
    if (ipId) {
      const [i1, i2, i3] = this.keys(ipId, day, month)
      const [ipOk] = await this.redis.quotaReserve(i1, i2, i3, requests, tokens, lim.ipRequests, lim.ipTokens, NO_LIMIT, secondsUntilNextUtcDay(now) + 3600, secondsUntilNextUtcMonth(now) + 3600)
      if (Number(ipOk) !== 1) {
        await this.redis.quotaAdjust(k1, k2, k3, -requests, -tokens)
        this.metrics.quotaDenied.inc({ reason: `${b.tier}_ip_daily` })
        throw new AppError(
          'QUOTA_EXCEEDED',
          b.tier === 'guest' ? 'Guests on your network have reached today\'s AI limit. Sign in to continue, or try again tomorrow.' : 'Your network has reached today\'s AI limit. It resets at midnight UTC.',
          { details: { limit: 'network_daily' }, retryAfterS: secondsUntilNextUtcDay(now) },
        )
      }
    }
    return { userId, ipId, requests, tokens, day, month, settled: false }
  }

  private async adjust(r: QuotaReservation, requests: number, tokens: number) {
    for (const id of [r.userId, r.ipId]) {
      if (!id) continue
      const [k1, k2, k3] = this.keys(id, r.day, r.month)
      await this.redis.quotaAdjust(k1, k2, k3, requests, tokens)
    }
  }

  /** Replace the token estimate with the provider's real count (may be higher or lower). */
  async reconcile(r: QuotaReservation, actualTokens: number) {
    if (r.settled) return
    r.settled = true
    await this.adjust(r, 0, actualTokens - r.tokens)
  }

  /** Give back a reservation that was not used (failure before the provider billed, abort, cached result). */
  async release(r: QuotaReservation, opts: { requests?: boolean } = { requests: true }) {
    if (r.settled) return
    r.settled = true
    await this.adjust(r, opts.requests === false ? 0 : -r.requests, -r.tokens)
  }

  /** Counts one validation report against today's report limit; returns how to give it back if the report fails. */
  async reserveReport(who: Budget | string): Promise<() => Promise<void>> {
    const b = asBudget(who)
    const now = new Date()
    const key = `hfb:q:rep:${b.id}:${utcDay(now)}`
    const limit = this.limitsFor(b.tier).reports
    const [ok] = await this.redis.quotaReserve(key, `${key}:x`, `${key}:y`, 1, 0, limit, 0, 0, secondsUntilNextUtcDay(now) + 3600, 1)
    if (Number(ok) !== 1) {
      this.metrics.quotaDenied.inc({ reason: 'daily_reports' })
      throw new AppError('QUOTA_EXCEEDED', limit === 0 ? 'Please sign in to create a validation report.' : `You can create ${limit} validation reports a day. Please try again tomorrow.`, { details: { limit: 'daily_reports' }, retryAfterS: secondsUntilNextUtcDay(now) })
    }
    return async () => void (await this.redis.quotaAdjust(key, `${key}:x`, `${key}:y`, -1, 0))
  }

  // ---------------------------------------------------------------- the whole service's daily spend
  /** Estimated cost in millionths of a dollar. */
  costMicro(inputTokens: number, outputTokens: number, searches = 0) {
    const c = this.config
    return Math.ceil(inputTokens * c.PRICE_INPUT_USD_PER_M + outputTokens * c.PRICE_OUTPUT_USD_PER_M + searches * c.PRICE_SEARCH_USD_PER_K * 1000)
  }

  /** Sets money (and Google searches) aside before a call, so the service can never start work past its daily budget. */
  async reserveSpend(tier: Budget['tier'], micro: number, searches: number): Promise<SpendReservation> {
    const now = new Date()
    const costKey = `hfb:spend:usd:${utcDay(now)}`
    const searchKey = `hfb:spend:search:${pacificDay(now)}`
    const share = tier === 'guest' ? this.config.BUDGET_GUEST_PERCENT / 100 : 1
    const [ok, reason] = await this.redis.spendReserve(costKey, searchKey, micro, searches, Math.floor(this.config.BUDGET_DAILY_USD * 1e6 * share), Math.floor(this.config.BUDGET_DAILY_SEARCHES * share), 2 * 86_400)
    if (Number(ok) !== 1) {
      this.metrics.quotaDenied.inc({ reason: `${reason}_${tier}` })
      throw new AppError('AI_DISABLED', tier === 'guest' ? 'Guest AI has reached its limit for today. Sign in to continue, or try again tomorrow.' : 'The AI has reached its limit for today. Please try again tomorrow.', {
        details: { limit: reason }, retryAfterS: secondsUntilNextUtcDay(now),
      })
    }
    return { costKey, searchKey, micro, searches, settled: false }
  }

  /** Replaces the money set aside with what the call really used (0 gives it all back). */
  async settleSpend(r: SpendReservation, micro: number, searches: number) {
    if (r.settled) return
    r.settled = true
    if (micro !== r.micro) await this.redis.incrby(r.costKey, micro - r.micro)
    if (searches !== r.searches) await this.redis.incrby(r.searchKey, searches - r.searches)
  }

  async spendToday() {
    const now = new Date()
    const [micro, searches] = await this.redis.mget(`hfb:spend:usd:${utcDay(now)}`, `hfb:spend:search:${pacificDay(now)}`)
    return {
      usd: { used: Number(micro ?? 0) / 1e6, limit: this.config.BUDGET_DAILY_USD },
      searches: { used: Number(searches ?? 0), limit: this.config.BUDGET_DAILY_SEARCHES },
      guestPercent: this.config.BUDGET_GUEST_PERCENT,
    }
  }

  /** One person's AI requests running at the same time; returns how to free the place. */
  async acquirePerson(who: Budget | string): Promise<() => Promise<void>> {
    const key = `hfb:ai:person:${asBudget(who).id}`
    const lease = randomUUID()
    const now = Date.now()
    // longer than the slowest stage (a validation report), so a place is only freed early by its own request
    if (Number(await this.redis.semAcquire(key, now, this.config.AI_USER_CONCURRENCY, now + 300_000, lease)) !== 1) {
      this.metrics.quotaDenied.inc({ reason: 'person_concurrency' })
      throw new AppError('AI_BUSY', 'The AI is still working on your last request. Please wait a moment and try again.', { retryAfterS: 5 })
    }
    return async () => void (await this.redis.zrem(key, lease))
  }

  async usage(who: Budget | string) {
    const b = asBudget(who)
    const userId = b.id
    const lim = this.limitsFor(b.tier)
    const now = new Date()
    const [k1, k2, k3] = this.keys(userId, utcDay(now), utcMonth(now))
    const [req, dtok, mtok] = await this.redis.mget(k1, k2, k3)
    return {
      day: utcDay(now),
      month: utcMonth(now),
      dailyRequests: { used: Number(req ?? 0), limit: lim.requests, resetsInS: secondsUntilNextUtcDay(now) },
      dailyTokens: { used: Number(dtok ?? 0), limit: lim.dayTokens, resetsInS: secondsUntilNextUtcDay(now) },
      monthlyTokens: { used: Number(mtok ?? 0), limit: lim.monthTokens, resetsInS: secondsUntilNextUtcMonth(now) },
    }
  }

  // ---------------------------------------------------------------- concurrency
  private async acquireLocal(signal?: AbortSignal) {
    if (this.inFlight < this.config.AI_INSTANCE_CONCURRENCY) {
      this.inFlight++
      return
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== go)
        this.metrics.quotaDenied.inc({ reason: 'instance_concurrency' })
        reject(new AppError('AI_BUSY', 'The AI is busy right now. Please try again in a moment.', { retryAfterS: 5 }))
      }, this.config.AI_QUEUE_WAIT_MS)
      const go = () => {
        clearTimeout(timer)
        this.inFlight++
        resolve()
      }
      signal?.addEventListener('abort', () => {
        clearTimeout(timer)
        this.waiters = this.waiters.filter((w) => w !== go)
        reject(new AppError('REQUEST_ABORTED', 'Request cancelled.'))
      }, { once: true })
      this.waiters.push(go)
    })
  }
  private releaseLocal() {
    this.inFlight--
    const next = this.waiters.shift()
    if (next) next()
  }

  /** Run fn while holding one local slot and one global (Redis) lease. */
  async withSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquireLocal(signal)
    const leaseId = randomUUID()
    let leased = false
    try {
      const deadline = Date.now() + this.config.AI_QUEUE_WAIT_MS
      for (;;) {
        const now = Date.now()
        leased = Number(await this.redis.semAcquire(SEM_KEY, now, this.config.AI_GLOBAL_CONCURRENCY, now + this.config.AI_LEASE_TTL_MS, leaseId)) === 1
        if (leased) break
        if (Date.now() >= deadline) {
          this.metrics.quotaDenied.inc({ reason: 'global_concurrency' })
          throw new AppError('AI_BUSY', 'The AI is busy right now. Please try again in a moment.', { retryAfterS: 5 })
        }
        await sleep(100 + Math.random() * 150, signal).catch(() => {
          throw new AppError('REQUEST_ABORTED', 'Request cancelled.')
        })
      }
      this.metrics.aiInFlight.inc()
      try {
        return await fn()
      } finally {
        this.metrics.aiInFlight.dec()
      }
    } finally {
      if (leased) await this.redis.zrem(SEM_KEY, leaseId).catch(() => {})
      this.releaseLocal()
    }
  }
}
