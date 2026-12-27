import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto'
import { AiLimits } from './ai/limits.js'
import { GeminiService } from './ai/gemini.js'
import type { Config } from './config.js'
import { createPool, type Db } from './db/client.js'
import type { Deps } from './deps.js'
import { createJobsProvider, type JobsProvider } from './jobs/provider.js'
import { AppError } from './lib/errors.js'
import { ipOf, rateLimit } from './lib/http.js'
import { createMetrics } from './lib/metrics.js'
import { createRedis, type AppRedis } from './lib/redis.js'
import advantage from './modules/advantage.js'
import business from './modules/business.js'
import coach from './modules/coach.js'
import fiveUs from './modules/fiveUs.js'
import jobs from './modules/jobs.js'
import opportunities from './modules/opportunities.js'
import portfolio from './modules/portfolio.js'
import reports from './modules/reports.js'
import { adminRoutes, healthRoutes, usageRoutes } from './modules/system.js'
import { storeRoutes } from './modules/store.js'
import validation from './modules/validation.js'
import validator from './modules/validator.js'
import { Authenticator, requireUser } from './plugins/auth.js'

export type BuildOverrides = { db?: Db; redis?: AppRedis; jobs?: JobsProvider | null; logger?: boolean }

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/

export async function buildApp(config: Config, overrides: BuildOverrides = {}): Promise<{ app: FastifyInstance; deps: Deps }> {
  const app = Fastify({
    // Count hops from our own side: trusting the whole X-Forwarded-For header would let callers choose their IP.
    trustProxy: config.TRUST_PROXY ? (_address: string, hop: number) => hop < config.TRUST_PROXY_HOPS : false,
    bodyLimit: config.BODY_LIMIT_BYTES,
    requestIdHeader: false,
    genReqId: (req) => {
      const h = req.headers['x-request-id']
      return typeof h === 'string' && REQUEST_ID.test(h) ? h : randomUUID()
    },
    logger:
      overrides.logger === false
        ? false
        : {
            level: config.LOG_LEVEL,
            // Never log credentials, cookies or request bodies (Five U's text is personal).
            redact: {
              paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-admin-token"]', 'req.headers["x-goog-api-key"]', '*.apiKey', '*.password', '*.token'],
              censor: '[redacted]',
            },
            serializers: {
              req: (r) => ({ method: r.method, url: r.url.replace(/([?&](?:app_key|key|token)=)[^&]+/gi, '$1[redacted]'), ip: r.ip }),
            },
          },
  })

  const metrics = createMetrics()
  const db = overrides.db ?? createPool(config)
  const redis = overrides.redis ?? (await createRedis(config.REDIS_URL))
  const limits = new AiLimits(redis, config, metrics)
  const gemini = new GeminiService(config, db, limits, metrics, app.log)
  const auth = new Authenticator(config, db, redis)
  const deps: Deps = { config, db, redis, metrics, limits, gemini, auth, jobs: overrides.jobs !== undefined ? overrides.jobs : createJobsProvider(config, redis), log: app.log }

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-site' },
    hsts: { maxAge: 31_536_000, includeSubDomains: true },
  })
  await app.register(cors, {
    origin: (origin, cb) => {
      // Server-to-server calls (the frontend proxy) send no Origin header.
      if (!origin) return cb(null, true)
      cb(null, config.CORS_ORIGINS.includes(origin))
    },
    methods: ['GET', 'POST', 'DELETE'],
    allowedHeaders: ['authorization', 'content-type', 'accept', 'x-request-id'],
    exposedHeaders: ['x-request-id', 'retry-after'],
    credentials: false,
    maxAge: 600,
  })

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id)
    reply.header('cache-control', 'no-store')
    if (req.url.startsWith('/metrics')) return
    await rateLimit(deps, `edge:${ipOf(req)}`, config.RATE_LIMIT_EDGE_PER_MIN)
  })
  app.addHook('onResponse', async (req, reply) => {
    metrics.httpDuration.observe({ method: req.method, route: req.routeOptions.url ?? 'unmatched', status: String(reply.statusCode) }, reply.elapsedTime / 1000)
  })

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    let e: AppError
    if (err instanceof AppError) e = err
    else if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') e = new AppError('PAYLOAD_TOO_LARGE', 'Request body is too large.')
    else if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') e = new AppError('VALIDATION_FAILED', 'Content-Type must be application/json.')
    else if (err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' || err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || err instanceof SyntaxError || err.statusCode === 400) e = new AppError('VALIDATION_FAILED', 'Request body must be valid JSON.')
    else e = new AppError('INTERNAL', 'Something went wrong. Please try again.')

    if (e.status >= 500) req.log.error({ err, code: e.code, cause: e.cause instanceof Error ? e.cause.message : undefined }, 'request failed')
    else req.log.info({ code: e.code }, 'request rejected')
    if (e.retryAfterS) reply.header('retry-after', String(e.retryAfterS))
    const status = e.status === 499 ? 400 : e.status
    return reply.code(status).send({ error: { code: e.code, message: e.message, requestId: req.id, ...(e.details && e.status < 500 ? { details: e.details } : {}) } })
  })
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found.', requestId: req.id } }))

  // ---- metrics (Prometheus). Protected by METRICS_TOKEN; disabled in production without it.
  app.get('/metrics', async (req, reply) => {
    if (config.METRICS_TOKEN) {
      const got = Buffer.from(createHash('sha256').update(String(req.headers.authorization ?? '')).digest('hex'))
      const want = Buffer.from(createHash('sha256').update(`Bearer ${config.METRICS_TOKEN}`).digest('hex'))
      if (!timingSafeEqual(got, want)) throw new AppError('UNAUTHENTICATED', 'Metrics token required.')
    } else if (config.NODE_ENV === 'production') throw new AppError('NOT_FOUND', 'Route not found.')
    const pool = db as unknown as { totalCount?: number; idleCount?: number; waitingCount?: number }
    metrics.dbPool.set({ state: 'total' }, pool.totalCount ?? 0)
    metrics.dbPool.set({ state: 'idle' }, pool.idleCount ?? 0)
    metrics.dbPool.set({ state: 'waiting' }, pool.waitingCount ?? 0)
    reply.header('content-type', metrics.registry.contentType)
    return metrics.registry.metrics()
  })

  await app.register(
    async (v1) => {
      await healthRoutes(v1, deps)

      await v1.register(async (admin) => adminRoutes(admin, deps))
      await v1.register(async (store) => storeRoutes(store, deps))

      await v1.register(async (p) => {
        p.addHook('preHandler', requireUser(auth))
        p.addHook('preHandler', async (req) => {
          const { budget } = req.user!
          await rateLimit(deps, `${budget.tier === 'guest' ? 'guest' : 'user'}:${budget.id}`, budget.tier === 'guest' ? config.RATE_LIMIT_GUEST_PER_MIN : config.RATE_LIMIT_USER_PER_MIN)
          const ip = req.user!.clientIp ?? (req.headers.authorization ? null : ipOf(req))
          if (ip) await rateLimit(deps, `ip:${ip}`, config.RATE_LIMIT_IP_PER_MIN)
        })
        for (const mod of [fiveUs, advantage, jobs, business, opportunities, portfolio, coach, validation, validator, reports, usageRoutes]) await mod(p, deps)
      })
    },
    { prefix: '/api/v1' },
  )

  app.addHook('onClose', async () => {
    if (!overrides.db) await db.end().catch(() => {})
    if (!overrides.redis) redis.disconnect()
  })

  return { app, deps }
}
