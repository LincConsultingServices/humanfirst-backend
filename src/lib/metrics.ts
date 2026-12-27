import client from 'prom-client'

export type Metrics = ReturnType<typeof createMetrics>

export function createMetrics() {
  const registry = new client.Registry()
  client.collectDefaultMetrics({ register: registry, prefix: 'hfb_' })

  const httpDuration = new client.Histogram({
    name: 'hfb_http_request_duration_seconds',
    help: 'HTTP request duration',
    labelNames: ['method', 'route', 'status'] as const,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120],
    registers: [registry],
  })
  const aiDuration = new client.Histogram({
    name: 'hfb_ai_request_duration_seconds',
    help: 'Gemini call duration (including retries)',
    labelNames: ['stage', 'model', 'outcome'] as const,
    buckets: [0.5, 1, 2, 4, 8, 15, 30, 60, 90, 120],
    registers: [registry],
  })
  const aiCalls = new client.Counter({
    name: 'hfb_ai_calls_total',
    help: 'Gemini calls by outcome',
    labelNames: ['stage', 'model', 'outcome'] as const,
    registers: [registry],
  })
  const aiTokens = new client.Counter({
    name: 'hfb_ai_tokens_total',
    help: 'Gemini tokens reported by the provider',
    labelNames: ['stage', 'model', 'kind'] as const,
    registers: [registry],
  })
  const aiProvider429 = new client.Counter({
    name: 'hfb_ai_provider_rate_limited_total',
    help: 'HTTP 429 responses received from Gemini (each attempt)',
    labelNames: ['model'] as const,
    registers: [registry],
  })
  const aiRetries = new client.Counter({
    name: 'hfb_ai_retries_total',
    help: 'Gemini retry attempts',
    labelNames: ['model', 'reason'] as const,
    registers: [registry],
  })
  const aiInFlight = new client.Gauge({ name: 'hfb_ai_in_flight', help: 'Gemini calls in flight on this instance', registers: [registry] })
  const aiCacheHits = new client.Counter({
    name: 'hfb_stage_reuse_total',
    help: 'Stage results returned from storage/cache instead of calling Gemini',
    labelNames: ['stage'] as const,
    registers: [registry],
  })
  const quotaDenied = new client.Counter({
    name: 'hfb_quota_denied_total',
    help: 'Requests denied by quota, rate limit, concurrency or kill switch',
    labelNames: ['reason'] as const,
    registers: [registry],
  })
  const aiSpend = new client.Counter({ name: 'hfb_ai_spend_usd_total', help: 'Estimated Gemini cost in US dollars', labelNames: ['stage', 'tier'] as const, registers: [registry] })
  const aiSearches = new client.Counter({ name: 'hfb_ai_searches_total', help: 'Google searches made by grounded research', labelNames: ['stage'] as const, registers: [registry] })
  const dbUp = new client.Gauge({ name: 'hfb_db_up', help: '1 if the last DB health check passed', registers: [registry] })
  const redisUp = new client.Gauge({ name: 'hfb_redis_up', help: '1 if the last Redis health check passed', registers: [registry] })
  const dbPool = new client.Gauge({ name: 'hfb_db_pool_clients', help: 'Postgres pool clients', labelNames: ['state'] as const, registers: [registry] })

  return { registry, httpDuration, aiDuration, aiCalls, aiTokens, aiProvider429, aiRetries, aiInFlight, aiCacheHits, quotaDenied, aiSpend, aiSearches, dbUp, redisUp, dbPool }
}
