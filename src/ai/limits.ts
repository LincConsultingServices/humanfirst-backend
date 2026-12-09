// Cost and capacity controls for AI work:
//  - kill switch (env AI_KILL_SWITCH or Redis flag set by an admin)
//  - per-user daily request limit + daily/monthly token budgets (atomic Redis Lua)
//  - global (cross-instance) concurrency semaphore + per-instance limiter
import { randomUUID } from 'node:crypto'
import type { Config } from '../config.js'
import { AppError } from '../lib/errors.js'
import type { Metrics } from '../lib/metrics.js'
import type { AppRedis } from '../lib/redis.js'
import { secondsUntilNextUtcDay, secondsUntilNextUtcMonth, sleep, utcDay, utcMonth } from '../lib/util.js'

export const KILL_KEY = 'hfb:ai:kill'
const SEM_KEY = 'hfb:ai:sem'

export type QuotaReservation = {
  userId: string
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

  /** Atomically reserve request count and/or estimated tokens. Throws QUOTA_EXCEEDED. */
  async reserve(userId: string, requests: number, tokens: number): Promise<QuotaReservation> {
    const now = new Date()
    const day = utcDay(now)
    const month = utcMonth(now)
    const [k1, k2, k3] = this.keys(userId, day, month)
    const [ok, reason] = await this.redis.quotaReserve(
      k1, k2, k3, requests, tokens,
      this.config.QUOTA_DAILY_REQUESTS, this.config.QUOTA_DAILY_TOKENS, this.config.QUOTA_MONTHLY_TOKENS,
      secondsUntilNextUtcDay(now) + 3600, secondsUntilNextUtcMonth(now) + 3600,
    )
    if (Number(ok) !== 1) {
      this.metrics.quotaDenied.inc({ reason: String(reason) })
      const monthly = reason === 'monthly_tokens'
      throw new AppError(
        'QUOTA_EXCEEDED',
        monthly ? 'You have reached your monthly AI limit.' : 'You have reached your daily AI limit. It resets at midnight UTC.',
        { details: { limit: reason }, retryAfterS: monthly ? secondsUntilNextUtcMonth(now) : secondsUntilNextUtcDay(now) },
      )
    }
    return { userId, requests, tokens, day, month, settled: false }
  }

  /** Replace the token estimate with the provider's real count (may be higher or lower). */
  async reconcile(r: QuotaReservation, actualTokens: number) {
    if (r.settled) return
    r.settled = true
    const [k1, k2, k3] = this.keys(r.userId, r.day, r.month)
    await this.redis.quotaAdjust(k1, k2, k3, 0, actualTokens - r.tokens)
  }

  /** Give back a reservation that was not used (failure before the provider billed, abort, cached result). */
  async release(r: QuotaReservation, opts: { requests?: boolean } = { requests: true }) {
    if (r.settled) return
    r.settled = true
    const [k1, k2, k3] = this.keys(r.userId, r.day, r.month)
    await this.redis.quotaAdjust(k1, k2, k3, opts.requests === false ? 0 : -r.requests, -r.tokens)
  }

  async usage(userId: string) {
    const now = new Date()
    const [k1, k2, k3] = this.keys(userId, utcDay(now), utcMonth(now))
    const [req, dtok, mtok] = await this.redis.mget(k1, k2, k3)
    return {
      day: utcDay(now),
      month: utcMonth(now),
      dailyRequests: { used: Number(req ?? 0), limit: this.config.QUOTA_DAILY_REQUESTS, resetsInS: secondsUntilNextUtcDay(now) },
      dailyTokens: { used: Number(dtok ?? 0), limit: this.config.QUOTA_DAILY_TOKENS, resetsInS: secondsUntilNextUtcDay(now) },
      monthlyTokens: { used: Number(mtok ?? 0), limit: this.config.QUOTA_MONTHLY_TOKENS, resetsInS: secondsUntilNextUtcMonth(now) },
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
