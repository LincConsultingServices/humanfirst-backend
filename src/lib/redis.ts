// Redis holds only short-lived shared state: rate-limit windows, quota counters,
// the global AI semaphore, the AI kill switch, assertion replay ids and
// NON-personalised cache entries. Personal stage results live in Postgres.
import { Redis } from 'ioredis'

const QUOTA_RESERVE = `
-- KEYS: 1 daily requests, 2 daily tokens, 3 monthly tokens
-- ARGV: 1 request inc, 2 token estimate, 3 req limit, 4 daily tok limit, 5 monthly tok limit, 6 daily ttl s, 7 monthly ttl s
local req = tonumber(redis.call('GET', KEYS[1]) or '0')
local dtok = tonumber(redis.call('GET', KEYS[2]) or '0')
local mtok = tonumber(redis.call('GET', KEYS[3]) or '0')
local rinc = tonumber(ARGV[1])
local est = tonumber(ARGV[2])
if rinc > 0 and req + rinc > tonumber(ARGV[3]) then return {0, 'daily_requests', req, dtok, mtok} end
if est > 0 and dtok + est > tonumber(ARGV[4]) then return {0, 'daily_tokens', req, dtok, mtok} end
if est > 0 and mtok + est > tonumber(ARGV[5]) then return {0, 'monthly_tokens', req, dtok, mtok} end
if rinc > 0 then req = redis.call('INCRBY', KEYS[1], rinc) redis.call('EXPIRE', KEYS[1], ARGV[6]) end
if est > 0 then
  dtok = redis.call('INCRBY', KEYS[2], est) redis.call('EXPIRE', KEYS[2], ARGV[6])
  mtok = redis.call('INCRBY', KEYS[3], est) redis.call('EXPIRE', KEYS[3], ARGV[7])
end
return {1, 'ok', req, dtok, mtok}
`

const QUOTA_ADJUST = `
-- KEYS: 1 daily requests, 2 daily tokens, 3 monthly tokens ; ARGV: 1 req delta, 2 token delta
local function adj(k, d)
  d = tonumber(d)
  if d == 0 then return end
  local v = redis.call('INCRBY', k, d)
  if v < 0 then redis.call('SET', k, 0, 'KEEPTTL') end
end
adj(KEYS[1], ARGV[1])
adj(KEYS[2], ARGV[2])
adj(KEYS[3], ARGV[2])
return 1
`

const SPEND_RESERVE = `
-- KEYS: 1 spend today (micro-dollars), 2 searches today ; ARGV: 1 cost, 2 searches, 3 cost limit, 4 search limit, 5 ttl s
local cost = tonumber(redis.call('GET', KEYS[1]) or '0')
local n = tonumber(redis.call('GET', KEYS[2]) or '0')
if cost + tonumber(ARGV[1]) > tonumber(ARGV[3]) then return {0, 'daily_spend'} end
if tonumber(ARGV[2]) > 0 and n + tonumber(ARGV[2]) > tonumber(ARGV[4]) then return {0, 'daily_searches'} end
redis.call('INCRBY', KEYS[1], ARGV[1]) redis.call('EXPIRE', KEYS[1], ARGV[5])
if tonumber(ARGV[2]) > 0 then redis.call('INCRBY', KEYS[2], ARGV[2]) redis.call('EXPIRE', KEYS[2], ARGV[5]) end
return {1, 'ok'}
`

const SEM_ACQUIRE = `
-- KEYS: 1 semaphore zset ; ARGV: 1 now ms, 2 limit, 3 lease expiry ms, 4 lease id
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], 600000)
  return 1
end
return 0
`

const WINDOW_HIT = `
-- KEYS: 1 counter ; ARGV: 1 window ms ; returns {count, pttl}
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) ttl = tonumber(ARGV[1]) end
return {n, ttl}
`

export type AppRedis = Redis & {
  quotaReserve(k1: string, k2: string, k3: string, rinc: number, est: number, rl: number, dl: number, ml: number, dttl: number, mttl: number): Promise<[number, string, number, number, number]>
  quotaAdjust(k1: string, k2: string, k3: string, rdelta: number, tdelta: number): Promise<number>
  spendReserve(kCost: string, kSearch: string, cost: number, searches: number, costLimit: number, searchLimit: number, ttl: number): Promise<[number, string]>
  semAcquire(key: string, now: number, limit: number, expiry: number, id: string): Promise<number>
  windowHit(key: string, windowMs: number): Promise<[number, number]>
}

function defineScripts(r: Redis): AppRedis {
  r.defineCommand('quotaReserve', { numberOfKeys: 3, lua: QUOTA_RESERVE })
  r.defineCommand('quotaAdjust', { numberOfKeys: 3, lua: QUOTA_ADJUST })
  r.defineCommand('spendReserve', { numberOfKeys: 2, lua: SPEND_RESERVE })
  r.defineCommand('semAcquire', { numberOfKeys: 1, lua: SEM_ACQUIRE })
  r.defineCommand('windowHit', { numberOfKeys: 1, lua: WINDOW_HIT })
  return r as AppRedis
}

export async function createRedis(url: string): Promise<AppRedis> {
  if (url.startsWith('memory://')) {
    // Development/test only (rejected in production by config). Single process, not persistent.
    const { default: RedisMock } = await import('ioredis-mock')
    return defineScripts(new RedisMock() as unknown as Redis)
  }
  const r = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    connectTimeout: 5_000,
    commandTimeout: 2_000,
    lazyConnect: false,
  })
  // Connection errors are surfaced through health checks and failed commands, not crashes.
  r.on('error', () => {})
  return defineScripts(r)
}
