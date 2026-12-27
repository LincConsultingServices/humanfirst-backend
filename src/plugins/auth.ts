// Authentication: the HumanFirst frontend (which owns login and sessions) verifies its own
// session cookie server-side, then calls this API with a short-lived EdDSA-signed JWT
// ("user assertion"). This backend holds only the PUBLIC key, verifies every protected
// request, rejects replays (jti), and loads/creates the user's profile row.
import type { FastifyReply, FastifyRequest } from 'fastify'
import { importSPKI, jwtVerify, type CryptoKey, type JWTPayload, type KeyObject } from 'jose'
import { timingSafeEqual, createHash } from 'node:crypto'
import type { Budget } from '../ai/limits.js'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import type { AppRedis } from '../lib/redis.js'

export type AuthUser = { id: string; externalId: string; role: 'user' | 'admin'; email: string | null; clientIp: string | null; budget: Budget }

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser
    actorType?: 'user' | 'admin_token'
  }
}

type ProfileRow = { id: string; external_user_id: string; role: 'user' | 'admin'; email: string | null; disabled_at: Date | null }

export class Authenticator {
  private key: CryptoKey | KeyObject | null = null
  private cache = new Map<string, { row: ProfileRow; at: number }>()
  private static CACHE_MS = 15_000

  constructor(
    private readonly config: Config,
    private readonly db: Db,
    private readonly redis: AppRedis,
  ) {}

  private async publicKey() {
    if (!this.key) {
      const pem = this.config.AUTH_ASSERTION_PUBLIC_KEY.replace(/\\n/g, '\n').trim()
      this.key = await importSPKI(pem, 'EdDSA')
    }
    return this.key
  }

  /** The website's server itself (not a visitor), for its private storage. */
  async verifyWebsite(req: FastifyRequest): Promise<void> {
    const payload = await this.checkToken(req, `${this.config.AUTH_ASSERTION_AUDIENCE}:store`)
    if (payload.sub !== 'website') throw new AppError('UNAUTHENTICATED', 'Sign in to continue.')
  }

  /** Checks signature, issuer, audience and age, and that the token was not used before. */
  private async checkToken(req: FastifyRequest, audience: string): Promise<JWTPayload> {
    const header = req.headers.authorization
    if (!header || !/^Bearer\s+\S+$/i.test(header)) throw new AppError('UNAUTHENTICATED', 'Sign in to continue.')
    const token = header.replace(/^Bearer\s+/i, '')
    if (token.length > 4096) throw new AppError('UNAUTHENTICATED', 'Sign in to continue.')

    let payload
    try {
      ;({ payload } = await jwtVerify(token, await this.publicKey(), {
        issuer: this.config.AUTH_ASSERTION_ISSUER,
        audience,
        algorithms: ['EdDSA'],
        maxTokenAge: `${this.config.AUTH_ASSERTION_MAX_AGE_S}s`,
        requiredClaims: ['sub', 'jti', 'iat', 'exp'],
        clockTolerance: 5,
      }))
    } catch {
      throw new AppError('UNAUTHENTICATED', 'Your session is invalid or expired. Please sign in again.')
    }
    const sub = String(payload.sub)
    const jti = String(payload.jti)
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sub) || jti.length < 16 || jti.length > 128) throw new AppError('UNAUTHENTICATED', 'Sign in to continue.')

    // One use per assertion: blocks replay of a captured token.
    const ttlMs = Math.max(1000, ((payload.exp ?? 0) * 1000 - Date.now()) + 10_000)
    const fresh = await this.redis.set(`hfb:jti:${createHash('sha256').update(jti).digest('hex').slice(0, 32)}`, '1', 'PX', ttlMs, 'NX')
    if (fresh !== 'OK') throw new AppError('UNAUTHENTICATED', 'Your session is invalid or expired. Please sign in again.')
    return payload
  }

  async verify(req: FastifyRequest): Promise<AuthUser> {
    const payload = await this.checkToken(req, this.config.AUTH_ASSERTION_AUDIENCE)
    const sub = String(payload.sub)

    const email = typeof payload.email === 'string' && payload.email.length <= 320 ? payload.email.toLowerCase() : null
    const name = typeof payload.name === 'string' ? payload.name.slice(0, 200) : null
    const row = await this.loadProfile(sub, email, name)
    if (row.disabled_at) throw new AppError('FORBIDDEN', 'This account is disabled.')
    // End-user IP as seen by the frontend (signed, so it cannot be spoofed by the caller).
    const cip = typeof payload.cip === 'string' && payload.cip.length <= 64 && /^[0-9a-fA-F:.]+$/.test(payload.cip) ? payload.cip : null
    // Who the AI allowance belongs to. `sub` can be one journey; `bud` is the person (their account, or their
    // guest id), so a new journey does not bring a new allowance. Both are signed by the frontend.
    const bud = typeof payload.bud === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(payload.bud) ? `b_${payload.bud}` : row.id
    const budget: Budget = { id: bud, tier: payload.tier === 'guest' ? 'guest' : 'member', ip: cip }
    return { id: row.id, externalId: row.external_user_id, role: row.role, email: row.email, clientIp: cip, budget }
  }

  private async loadProfile(externalId: string, email: string | null, name: string | null): Promise<ProfileRow> {
    const hit = this.cache.get(externalId)
    if (hit && Date.now() - hit.at < Authenticator.CACHE_MS && hit.row.email === email) return hit.row
    const r = await this.db.query<ProfileRow>(
      `INSERT INTO user_profiles (external_user_id, email, display_name, last_seen_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (external_user_id) DO UPDATE
         SET email = COALESCE(EXCLUDED.email, user_profiles.email),
             display_name = COALESCE(EXCLUDED.display_name, user_profiles.display_name),
             last_seen_at = now()
       RETURNING id, external_user_id, role, email, disabled_at`,
      [externalId, email, name],
    )
    const row = r.rows[0]
    if (this.cache.size > 10_000) this.cache.clear()
    this.cache.set(externalId, { row, at: Date.now() })
    return row
  }

  /** Admin: either a user with role=admin, or the ADMIN_API_TOKEN (constant-time compare). */
  async verifyAdmin(req: FastifyRequest): Promise<void> {
    const token = req.headers['x-admin-token']
    if (typeof token === 'string' && this.config.ADMIN_API_TOKEN) {
      const a = Buffer.from(createHash('sha256').update(token).digest('hex'))
      const b = Buffer.from(createHash('sha256').update(this.config.ADMIN_API_TOKEN).digest('hex'))
      if (timingSafeEqual(a, b)) {
        req.actorType = 'admin_token'
        return
      }
      throw new AppError('UNAUTHENTICATED', 'Invalid admin token.')
    }
    req.user = await this.verify(req)
    if (req.user.role !== 'admin') throw new AppError('FORBIDDEN', 'Admin access required.')
    req.actorType = 'user'
  }
}

export function requireUser(auth: Authenticator) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    req.user = await auth.verify(req)
    req.actorType = 'user'
  }
}
