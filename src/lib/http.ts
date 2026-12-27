// Shared request helpers: Zod parsing, consistent envelopes, rate limiting,
// cancellation, optional Server-Sent Events, and audit logging.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { createHash } from 'node:crypto'
import { setMaxListeners } from 'node:events'
import { z } from 'zod'
import type { Deps } from '../deps.js'
import type { AiCtx } from '../ai/gemini.js'
import type { QuotaReservation } from '../ai/limits.js'
import { AppError } from './errors.js'

export function parse<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const r = schema.safeParse(value ?? {})
  if (!r.success) {
    const issues = r.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message }))
    throw new AppError('VALIDATION_FAILED', issues[0] ? `${issues[0].path || 'body'}: ${issues[0].message}` : 'Invalid request.', { details: issues })
  }
  return r.data
}

export const ipOf = (req: FastifyRequest) => req.ip || 'unknown'
export const ipHash = (ip: string) => createHash('sha256').update(`hfb-ip:${ip}`).digest('hex').slice(0, 24)

/** Fixed-window limiter in Redis. Throws RATE_LIMITED with Retry-After. */
export async function rateLimit(deps: Deps, bucket: string, limit: number, windowMs = 60_000) {
  const [count, pttl] = await deps.redis.windowHit(`hfb:rl:${bucket}`, windowMs)
  if (Number(count) > limit) {
    deps.metrics.quotaDenied.inc({ reason: bucket.split(':')[0] + '_rate_limit' })
    throw new AppError('RATE_LIMITED', 'Too many requests. Please slow down.', { retryAfterS: Math.max(1, Math.ceil(Number(pttl) / 1000)) })
  }
}

export async function audit(
  deps: Deps,
  req: FastifyRequest,
  action: string,
  target?: { type: string; id: string },
  meta: Record<string, unknown> = {},
) {
  try {
    await deps.db.query(
      `INSERT INTO audit_logs (actor_user_id, actor_type, action, target_type, target_id, request_id, ip_hash, meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [req.user?.id ?? null, req.actorType ?? 'user', action, target?.type ?? null, target?.id ?? null, req.id, ipHash(ipOf(req)), meta],
    )
  } catch (e) {
    req.log.error({ err: e instanceof Error ? e.message : String(e), action }, 'audit log write failed')
  }
}

/**
 * Context for a stage service: who is asking, cancellation, progress events, and the
 * per-user daily request reservation (taken only when the stage really needs Gemini).
 */
export class StageCtx {
  readonly ai: AiCtx
  private reservation: QuotaReservation | null = null
  private leavePerson: (() => Promise<void>) | null = null
  private returnReport: (() => Promise<void>) | null = null

  constructor(
    private readonly deps: Deps,
    readonly req: FastifyRequest,
    readonly signal: AbortSignal,
    readonly progress: (step: string, detail?: Record<string, unknown>) => void,
  ) {
    this.ai = { userId: req.user!.id, budget: req.user!.budget, requestId: req.id, route: req.routeOptions.url ?? req.url, signal }
  }

  get userId() {
    return this.req.user!.id
  }

  /** Called once before the first Gemini call of this request: checks kill switch, then counts 1 daily request. */
  async beginAi(opts: { report?: boolean } = {}) {
    if (this.reservation) return
    await this.deps.limits.assertAiEnabled()
    this.leavePerson = await this.deps.limits.acquirePerson(this.ai.budget)
    if (opts.report) this.returnReport = await this.deps.limits.reserveReport(this.ai.budget)
    this.reservation = await this.deps.limits.reserve(this.ai.budget, 1, 0)
    await this.deps.db
      .query(
        `INSERT INTO usage_daily (user_id, day, requests, tokens) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 1, 0)
         ON CONFLICT (user_id, day) DO UPDATE SET requests = usage_daily.requests + 1`,
        [this.userId],
      )
      .catch(() => {})
  }

  /** Failed operations do not use up the daily request allowance. */
  async onFailure() {
    if (this.reservation) await this.deps.limits.release(this.reservation).catch(() => {})
    await this.returnReport?.().catch(() => {})
  }
  /** Always runs at the end: the person may start another AI request. */
  async end() {
    await this.leavePerson?.().catch(() => {})
  }
  async onSuccess() {
    if (this.reservation) this.reservation.settled = true
  }
}

const wantsStream = (req: FastifyRequest) => (req.headers.accept ?? '').includes('text/event-stream')

/**
 * Run a stage service and reply as JSON ({ data, meta }) or, if the client asked for
 * text/event-stream, as SSE (progress… then result or error). Client disconnects abort the work.
 */
export async function runStage<T>(
  deps: Deps,
  req: FastifyRequest,
  reply: FastifyReply,
  work: (ctx: StageCtx) => Promise<{ data: T; reused?: boolean; status?: number }>,
) {
  const controller = new AbortController()
  setMaxListeners(100, controller.signal) // one listener per Gemini attempt/sleep in long stages
  const onClose = () => {
    // 'close' on the response fires on completion too; only a close before the response finished is a disconnect.
    if (!reply.raw.writableFinished) controller.abort(new AppError('REQUEST_ABORTED', 'Client disconnected.'))
  }
  reply.raw.once('close', onClose)

  const stream = wantsStream(req)
  let heartbeat: NodeJS.Timeout | undefined
  const send = (event: string, payload: unknown) => {
    if (!reply.raw.writableEnded) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  if (stream) {
    reply.hijack()
    const headers = { ...reply.getHeaders(), 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-request-id': req.id }
    reply.raw.writeHead(200, headers as Record<string, string>)
    heartbeat = setInterval(() => !reply.raw.writableEnded && reply.raw.write(': keep-alive\n\n'), 15_000)
  }

  const ctx = new StageCtx(deps, req, controller.signal, (step, detail) => stream && send('progress', { step, ...detail }))
  try {
    const out = await work(ctx)
    await ctx.onSuccess()
    await ctx.end()
    if (out.reused) deps.metrics.aiCacheHits.inc({ stage: req.routeOptions.url ?? 'unknown' })
    const body = { data: out.data, meta: { requestId: req.id, reused: !!out.reused } }
    if (stream) {
      send('result', body)
      reply.raw.end()
      return reply
    }
    return reply.code(out.status ?? 200).send(body)
  } catch (e) {
    await ctx.onFailure()
    await ctx.end()
    if (!stream) throw e
    const err = e instanceof AppError ? e : new AppError('INTERNAL', 'Something went wrong. Please try again.')
    if (!(e instanceof AppError)) req.log.error({ err: e }, 'stage failed')
    send('error', { error: { code: err.code, message: err.message, requestId: req.id } })
    reply.raw.end()
    return reply
  } finally {
    if (heartbeat) clearInterval(heartbeat)
  }
}

// Common schemas
export const Uuid = z.string().uuid()
export const Regenerate = z.boolean().optional().default(false)
export const Location = z.object({
  city: z.string().trim().max(80).default(''),
  region: z.string().trim().max(80).default(''),
  country: z.string().trim().min(2).max(80),
})
export type LocationT = z.infer<typeof Location>
export const locationText = (l: LocationT) => [l.city, l.region, l.country].filter(Boolean).join(', ')
