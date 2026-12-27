// Usage summary (authenticated), health (public) and admin controls.
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Deps } from '../deps.js'
import { many } from '../db/client.js'
import { audit, parse } from '../lib/http.js'

export async function usageRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/usage/summary', async (req) => {
    const uid = req.user!.id
    const [live, last30, byStage] = await Promise.all([
      deps.limits.usage(req.user!.budget),
      many<{ day: string; requests: number; tokens: string }>(deps.db, `SELECT day::text, requests, tokens FROM usage_daily WHERE user_id = $1 AND day >= (now() AT TIME ZONE 'utc')::date - 29 ORDER BY day DESC`, [uid]),
      many<{ stage: string; calls: number; tokens: string; failures: number }>(
        deps.db,
        `SELECT stage, count(*)::int AS calls, COALESCE(sum(total_tokens),0) AS tokens, count(*) FILTER (WHERE outcome <> 'ok')::int AS failures
         FROM ai_usage_logs WHERE user_id = $1 AND created_at >= date_trunc('month', now()) GROUP BY stage ORDER BY stage`,
        [uid],
      ),
    ])
    return {
      data: {
        limits: live,
        tier: req.user!.budget.tier,
        aiEnabled: !(await deps.limits.killSwitchOn()),
        last30Days: last30.map((d) => ({ day: d.day, requests: d.requests, tokens: Number(d.tokens) })),
        thisMonthByStage: byStage.map((s) => ({ stage: s.stage, calls: s.calls, tokens: Number(s.tokens), failures: s.failures })),
      },
      meta: { requestId: req.id },
    }
  })
}

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])

export async function healthRoutes(app: FastifyInstance, deps: Deps) {
  app.get('/health', async (req, reply) => {
    const deep = (req.query as Record<string, string> | undefined)?.deep === '1'
    if (!deep) return { data: { status: 'ok' }, meta: { requestId: req.id } }
    const [db, redis] = await Promise.allSettled([withTimeout(deps.db.query('SELECT 1'), 2000), withTimeout(deps.redis.ping(), 2000)])
    deps.metrics.dbUp.set(db.status === 'fulfilled' ? 1 : 0)
    deps.metrics.redisUp.set(redis.status === 'fulfilled' ? 1 : 0)
    const ok = db.status === 'fulfilled' && redis.status === 'fulfilled'
    return reply.code(ok ? 200 : 503).send({
      data: {
        status: ok ? 'ok' : 'degraded',
        checks: { database: db.status === 'fulfilled' ? 'ok' : 'down', redis: redis.status === 'fulfilled' ? 'ok' : 'down' },
        ai: { configured: !!deps.config.GEMINI_API_KEY, killSwitch: await deps.limits.killSwitchOn().catch(() => null) },
      },
      meta: { requestId: req.id },
    })
  })
}

export async function adminRoutes(app: FastifyInstance, deps: Deps) {
  app.addHook('preHandler', async (req) => deps.auth.verifyAdmin(req))

  app.get('/admin/ai-kill-switch', async (req) => ({
    data: { enabled: await deps.limits.killSwitchOn(), forcedByEnv: deps.config.AI_KILL_SWITCH },
    meta: { requestId: req.id },
  }))

  // Today's estimated spend and searches for the whole service.
  app.get('/admin/ai-budget', async (req) => ({ data: await deps.limits.spendToday(), meta: { requestId: req.id } }))

  app.post('/admin/ai-kill-switch', async (req) => {
    const body = parse(z.object({ enabled: z.boolean(), reason: z.string().trim().max(300).optional() }), req.body)
    await deps.limits.setKillSwitch(body.enabled)
    await audit(deps, req, body.enabled ? 'admin.ai_kill_switch.on' : 'admin.ai_kill_switch.off', undefined, { reason: body.reason ?? null })
    req.log.warn({ enabled: body.enabled, actorType: req.actorType }, 'AI kill switch changed')
    return { data: { enabled: await deps.limits.killSwitchOn(), forcedByEnv: deps.config.AI_KILL_SWITCH }, meta: { requestId: req.id } }
  })
}
