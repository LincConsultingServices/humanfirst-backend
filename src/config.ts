// All configuration comes from environment variables, validated once at startup.
// Secrets (GEMINI_API_KEY, DATABASE_URL, tokens) are never logged and never sent to clients.
import { z } from 'zod'

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())))
const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) => z.coerce.number().int().min(min).max(max).default(def)
const list = z
  .string()
  .default('')
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))

const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: int(8080, 1, 65535),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: bool.default(true),
  /** How many trusted proxies sit in front (Cloud Run alone = 1, load balancer + Cloud Run = 2). X-Forwarded-For values before those can be forged. */
  TRUST_PROXY_HOPS: int(1, 1, 5),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DB_POOL_MAX: int(10, 1, 200),
  DB_STATEMENT_TIMEOUT_MS: int(10_000, 100),
  DB_SSL: bool.default(false),

  /** redis://… or rediss://…  ("memory://" = in-process fake, development/test only) */
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),

  CORS_ORIGINS: list,
  BODY_LIMIT_BYTES: int(64 * 1024, 1024, 5 * 1024 * 1024),

  // Auth: the frontend signs a short-lived EdDSA assertion; the backend only holds the public key.
  AUTH_ASSERTION_PUBLIC_KEY: z.string().min(1, 'AUTH_ASSERTION_PUBLIC_KEY is required'),
  AUTH_ASSERTION_ISSUER: z.string().default('humanfirst-web'),
  AUTH_ASSERTION_AUDIENCE: z.string().default('human-first-backend'),
  AUTH_ASSERTION_MAX_AGE_S: int(120, 10, 900),

  ADMIN_API_TOKEN: z.string().min(32).optional().or(z.literal('').transform(() => undefined)),
  METRICS_TOKEN: z.string().min(16).optional().or(z.literal('').transform(() => undefined)),

  GEMINI_API_KEY: z.string().optional().or(z.literal('').transform(() => undefined)),
  GEMINI_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com/v1beta'),
  /** The one model every AI step uses. */
  GEMINI_MODEL: z.string().regex(/^[a-z0-9.-]+$/).default('gemini-3.8-flash'),
  // Optional, normally empty: a different model for the quick or the deep steps.
  GEMINI_FAST_MODEL: z.string().default(''),
  GEMINI_DEEP_MODEL: z.string().default(''),
  /** Off when empty, so the model never changes by itself. If set, it gets one last try after the main model keeps failing. */
  GEMINI_BACKUP_MODEL: z.string().default(''),
  GEMINI_TIMEOUT_MS: int(60_000, 100),
  GEMINI_RESEARCH_TIMEOUT_MS: int(90_000, 100),
  GEMINI_MAX_RETRIES: int(2, 0, 6),
  GEMINI_RETRY_BASE_MS: int(500, 10),
  GEMINI_RETRY_MAX_MS: int(8_000, 10),
  GEMINI_MAX_OUTPUT_TOKENS_FAST: int(4_096, 256, 65_536),
  GEMINI_MAX_OUTPUT_TOKENS_DEEP: int(12_000, 256, 65_536),
  GEMINI_MAX_INPUT_CHARS: int(40_000, 1000),

  AI_KILL_SWITCH: bool.default(false),
  AI_GLOBAL_CONCURRENCY: int(40, 1),
  AI_INSTANCE_CONCURRENCY: int(20, 1),
  AI_QUEUE_WAIT_MS: int(3_000, 0, 60_000),
  AI_LEASE_TTL_MS: int(180_000, 10_000),

  // Signed-in members
  QUOTA_DAILY_REQUESTS: int(40, 1),
  QUOTA_DAILY_TOKENS: int(200_000, 1000),
  QUOTA_MONTHLY_TOKENS: int(1_000_000, 1000),
  QUOTA_DAILY_REPORTS: int(3, 0),
  // Guests (the assertion says tier=guest)
  QUOTA_GUEST_DAILY_REQUESTS: int(15, 0),
  QUOTA_GUEST_DAILY_TOKENS: int(75_000, 0),
  QUOTA_GUEST_MONTHLY_TOKENS: int(150_000, 0),
  QUOTA_GUEST_DAILY_REPORTS: int(0, 0),
  // Everyone behind one IP address together. High, because a school or an event shares one address,
  // but it bounds what clearing cookies or opening many accounts can gain.
  QUOTA_GUEST_IP_DAILY_REQUESTS: int(150, 0),
  QUOTA_GUEST_IP_DAILY_TOKENS: int(750_000, 0),
  QUOTA_IP_DAILY_REQUESTS: int(600, 1),
  QUOTA_IP_DAILY_TOKENS: int(3_000_000, 1000),
  /** AI requests one person may have running at the same time. */
  AI_USER_CONCURRENCY: int(2, 1, 20),

  // The whole service together, per day. Guests stop first, at BUDGET_GUEST_PERCENT of each.
  BUDGET_DAILY_USD: z.coerce.number().min(0).max(100_000).default(50),
  BUDGET_DAILY_SEARCHES: int(1_400, 0),
  BUDGET_GUEST_PERCENT: int(80, 0, 100),
  // Prices behind the spend estimate (gemini-3.8-flash from January 2027; update when Google's change).
  PRICE_INPUT_USD_PER_M: z.coerce.number().min(0).default(1.5),
  PRICE_OUTPUT_USD_PER_M: z.coerce.number().min(0).default(7.5),
  PRICE_SEARCH_USD_PER_K: z.coerce.number().min(0).default(14),
  /** Google searches set aside for one research call until the real number is known. */
  SEARCH_RESERVE_PER_CALL: int(4, 1, 50),

  RATE_LIMIT_USER_PER_MIN: int(60, 1),
  RATE_LIMIT_GUEST_PER_MIN: int(20, 1),
  /** Per end-user IP, taken from the signed assertion's `cip` claim (the frontend proxy adds it). */
  RATE_LIMIT_IP_PER_MIN: int(120, 1),
  /** Per connecting IP (before auth). Behind the frontend proxy this is the proxy's IP, so keep it high. */
  RATE_LIMIT_EDGE_PER_MIN: int(1200, 1),

  ADZUNA_APP_ID: z.string().optional().or(z.literal('').transform(() => undefined)),
  ADZUNA_APP_KEY: z.string().optional().or(z.literal('').transform(() => undefined)),
  ADZUNA_COUNTRY: z.string().regex(/^[a-z]{2}$/).default('us'),
  ADZUNA_BASE_URL: z.string().url().default('https://api.adzuna.com/v1/api'),
  JOBS_CACHE_TTL_S: int(1800, 0),
})

export type Config = z.infer<typeof Env>

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env)
  if (!parsed.success) {
    // Only names and messages, never values.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid configuration: ${problems}`)
  }
  const c = parsed.data
  if (c.NODE_ENV === 'production') {
    if (c.REDIS_URL.startsWith('memory://')) throw new Error('Invalid configuration: REDIS_URL=memory:// is not allowed in production')
    if (!c.CORS_ORIGINS.length) throw new Error('Invalid configuration: CORS_ORIGINS must be set in production')
  }
  return c
}
