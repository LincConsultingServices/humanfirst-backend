// Private storage for the website's server: its accounts, journeys and other records, analytics events and
// shared rate-limit counters. Browsers never reach this. It needs a signature made for the audience
// "<audience>:store", so a visitor's own assertion is refused here, and this one is refused everywhere else.
import type { FastifyInstance } from 'fastify'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Deps } from '../deps.js'
import { many, one } from '../db/client.js'
import { AppError, notFound } from '../lib/errors.js'
import { parse } from '../lib/http.js'

const DOC_LIMIT_BYTES = 2 * 1024 * 1024
const PAGE = 100
const Id = z.string().regex(/^[A-Za-z0-9_-]{6,80}$/)
const Collection = z.enum(['sessions', 'users', 'validations', 'pitches', 'plans', 'portfolios', 'waitlist'])
const Doc = z.looseObject({ id: Id, userId: z.string().max(100).nullish(), sessionId: z.string().max(100).nullish(), email: z.string().max(320).nullish() })
const ListQuery = z.object({
  userId: z.string().max(100).optional(),
  sessionId: z.string().max(100).optional(),
  email: z.string().max(320).optional(),
  after: z.string().max(80).default(''),
})
const EventBody = z.object({ event: z.string().min(1).max(60), props: z.record(z.string(), z.unknown()).default({}) })
const HitBody = z.object({ key: z.string().min(1).max(400), max: z.number().int().min(1).max(1_000_000), windowMs: z.number().int().min(1000).max(7 * 86_400_000) })

export async function storeRoutes(app: FastifyInstance, deps: Deps) {
  app.addHook('onRequest', async (req) => deps.auth.verifyWebsite(req))
  const meta = (req: { id: string }) => ({ requestId: req.id })

  app.get('/store/docs/:collection/:id', async (req) => {
    const p = parse(z.object({ collection: Collection, id: Id }), req.params)
    const row = await one<{ doc: unknown }>(deps.db, 'SELECT doc FROM web_documents WHERE collection = $1 AND id = $2', [p.collection, p.id])
    if (!row) throw notFound('Document')
    return { data: row.doc, meta: meta(req) }
  })

  app.put('/store/docs/:collection/:id', { bodyLimit: DOC_LIMIT_BYTES }, async (req) => {
    const p = parse(z.object({ collection: Collection, id: Id }), req.params)
    const doc = parse(Doc, req.body)
    if (doc.id !== p.id) throw new AppError('VALIDATION_FAILED', 'The document id does not match.')
    try {
      await deps.db.query(
        `INSERT INTO web_documents (collection, id, user_id, session_id, email, doc) VALUES ($1,$2,$3,$4,$5,$6::json)
         ON CONFLICT (collection, id) DO UPDATE
           SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, email = EXCLUDED.email, doc = EXCLUDED.doc, updated_at = now()`,
        [p.collection, p.id, doc.userId ?? null, doc.sessionId ?? null, p.collection === 'users' ? (doc.email?.toLowerCase() ?? null) : null, JSON.stringify(req.body)],
      )
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError('CONFLICT', 'An account with this email already exists.')
      throw e
    }
    return { data: { ok: true }, meta: meta(req) }
  })

  // Pages of 100 in id order: ask again with after=<next> until next is null.
  app.get('/store/docs/:collection', async (req) => {
    const { collection } = parse(z.object({ collection: Collection }), req.params)
    const q = parse(ListQuery, req.query)
    const rows = await many<{ id: string; doc: unknown }>(
      deps.db,
      `SELECT id, doc FROM web_documents
       WHERE collection = $1 AND id COLLATE "C" > $2
         AND ($3::text IS NULL OR user_id = $3) AND ($4::text IS NULL OR session_id = $4) AND ($5::text IS NULL OR email = $5)
       ORDER BY id COLLATE "C" LIMIT ${PAGE}`,
      [collection, q.after, q.userId ?? null, q.sessionId ?? null, q.email?.toLowerCase() ?? null],
    )
    return { data: { items: rows.map((r) => r.doc), next: rows.length === PAGE ? rows[PAGE - 1].id : null }, meta: meta(req) }
  })

  app.post('/store/events', async (req) => {
    const b = parse(EventBody, req.body)
    await deps.db.query('INSERT INTO web_events (event, props) VALUES ($1, $2)', [b.event, b.props])
    return { data: { ok: true }, meta: meta(req) }
  })

  app.get('/store/events', async (req) => {
    const { after } = parse(z.object({ after: z.coerce.number().int().min(0).default(0) }), req.query)
    const rows = await many<{ id: string; event: string; at: Date; props: Record<string, unknown> }>(deps.db, 'SELECT id, event, at, props FROM web_events WHERE id > $1 ORDER BY id LIMIT 5000', [after])
    return { data: { items: rows.map((r) => ({ ...r.props, event: r.event, at: r.at.toISOString() })), next: rows.length === 5000 ? Number(rows.at(-1)!.id) : null }, meta: meta(req) }
  })

  // The website's own limits (sign-in attempts, emails, forms), shared by all of its instances.
  app.post('/store/hits', async (req) => {
    const b = parse(HitBody, req.body)
    const [count] = await deps.redis.windowHit(`hfb:web:${createHash('sha256').update(b.key).digest('hex').slice(0, 40)}`, b.windowMs)
    return { data: { limited: Number(count) > b.max }, meta: meta(req) }
  })
}
