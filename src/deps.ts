import type { FastifyBaseLogger } from 'fastify'
import type { AiLimits } from './ai/limits.js'
import type { GeminiService } from './ai/gemini.js'
import type { Config } from './config.js'
import type { Db } from './db/client.js'
import type { JobsProvider } from './jobs/provider.js'
import type { Metrics } from './lib/metrics.js'
import type { AppRedis } from './lib/redis.js'
import type { Authenticator } from './plugins/auth.js'

export type Deps = {
  config: Config
  db: Db
  redis: AppRedis
  metrics: Metrics
  limits: AiLimits
  gemini: GeminiService
  jobs: JobsProvider | null
  auth: Authenticator
  log: FastifyBaseLogger
}
