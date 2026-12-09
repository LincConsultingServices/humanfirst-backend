# Frontend integration (HumanFirst Next.js app)

> **Status:** proposal only. No frontend file has been changed. The changes below are for Phase 9, after you review them.

## Files in `LincConsultingServices/humanfirst` that would change

| File | Change |
|---|---|
| `lib/fa/backend.ts` | **New.** Signs user assertions; server-only |
| `app/api/backend/[...path]/route.ts` | **New.** Same-origin proxy: verifies the existing cookie, then forwards to the backend |
| `components/fa/client.ts` | Add a `backend()` helper next to the existing `api()` |
| `components/fa/accelerator.tsx` | Behind a feature flag, call the new endpoints instead of `/api/fa/ai` |
| `app/future-accelerator/portfolio/*`, `validator/*`, `dashboard/*` | Same, for portfolio, validation and reports |
| `.env.example` / Cloud Run env | `BACKEND_URL`, `BACKEND_ASSERTION_PRIVATE_KEY`, `NEXT_PUBLIC_FA_BACKEND=1` (flag) |

Nothing else changes: login, register, cookies, pages, styles and the existing `/api/fa/*` routes stay as they are. The flag makes rollback a single env change.

## 1. `lib/fa/backend.ts` (new, server-only)

```ts
import 'server-only'
import { importPKCS8, SignJWT } from 'jose'
import { randomUUID } from 'crypto'
import type { User } from './types'

let key: CryptoKey | null = null
async function signingKey() {
  key ??= await importPKCS8(process.env.BACKEND_ASSERTION_PRIVATE_KEY!.replace(/\\n/g, '\n'), 'EdDSA')
  return key
}

/** A 60-second, single-use assertion for this user. Never sent to the browser. */
export async function userAssertion(user: User, clientIp?: string) {
  return new SignJWT({ email: user.email, name: user.profile.fullName, ...(clientIp ? { cip: clientIp } : {}) })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setSubject(user.id)
    .setIssuer('humanfirst-web')
    .setAudience('human-first-backend')
    .setIssuedAt()
    .setJti(randomUUID())
    .setExpirationTime('60s')
    .sign(await signingKey())
}
```
(`jose` would be a new frontend dependency. It is small and has no dependencies of its own.)

## 2. `app/api/backend/[...path]/route.ts` (new)

```ts
import { NextRequest } from 'next/server'
import { currentUser } from '@/lib/fa/auth'
import { userAssertion } from '@/lib/fa/backend'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

const ALLOWED = /^(five-us\/analyze|five-us\/latest|advantage\/(generate|latest)|jobs\/discover|business\/discover|opportunities\/(match|select|selected(\/[0-9a-f-]{36})?)|portfolio\/(generate|[0-9a-f-]{36})|validation\/(run|[0-9a-f-]{36}(\/evidence)?)|reports(\/generate|\/[0-9a-f-]{36})?|usage\/summary)$/

async function forward(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const path = (await params).path.join('/')
  if (!ALLOWED.test(path)) return Response.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, { status: 404 })
  // CSRF defence for this cookie-authenticated route: browsers send Origin on POST/DELETE.
  const origin = req.headers.get('origin')
  if (req.method !== 'GET' && origin && origin !== req.nextUrl.origin) return Response.json({ error: { code: 'FORBIDDEN', message: 'Bad origin' } }, { status: 403 })

  const user = await currentUser()                         // existing cookie check, server-side
  if (!user) return Response.json({ error: { code: 'UNAUTHENTICATED', message: 'Please sign in.' } }, { status: 401 })

  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  const res = await fetch(`${process.env.BACKEND_URL}/api/v1/${path}${req.nextUrl.search}`, {
    method: req.method,
    headers: {
      authorization: `Bearer ${await userAssertion(user, ip)}`,
      'content-type': 'application/json',
      accept: req.headers.get('accept') ?? 'application/json',
      'x-request-id': crypto.randomUUID(),
    },
    body: req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.text(),
    signal: req.signal,                                    // browser disconnect → backend cancels Gemini
  })
  // Pass the body through unchanged (also works for text/event-stream).
  return new Response(res.body, {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') ?? 'application/json', 'x-request-id': res.headers.get('x-request-id') ?? '', ...(res.headers.get('retry-after') ? { 'retry-after': res.headers.get('retry-after')! } : {}) },
  })
}
export { forward as GET, forward as POST, forward as DELETE }
```
If the backend runs with `--no-allow-unauthenticated`, also add a Google ID token for the backend URL (`google-auth-library` `getIdTokenClient(BACKEND_URL)`) in an `x-serverless-authorization` header.

## 3. Client calls

```ts
// components/fa/client.ts: next to the existing api()
export const backend = <T = any>(path: string, json?: unknown) => api<T>(`/api/backend/${path}`, json === undefined ? {} : { json })
```
```ts
// e.g. in accelerator.tsx, behind the flag
const { data: five } = await backend('five-us/analyze', fiveU)                 // { love, help, learned, survived, walked }
const { data: adv }  = await backend('advantage/generate', { followUpAnswers }) // answers to five.analysis.followUpQuestions
const { data: jobs } = await backend('jobs/discover', { location: { city, region: state, country } })
// Show jobs.verified with "Live listing" badges and links; show jobs.aiSuggested labelled "AI-suggested role, not a vacancy".
const { data: biz }  = await backend('business/discover', { location: { city, region: state, country } })
// Show biz.opportunities[i].evidence (with links) apart from .assumptions.
const { data: sel }  = await backend('opportunities/select', { kind: 'business', opportunityId: biz.opportunities[0].id })
const { data: port } = await backend('portfolio/generate', { selectionId: sel.id })
const { data: val }  = await backend('validation/run', { selectionId: sel.id })
// Show val.aiAssessment.disclaimer prominently; real-world results go through validation/:id/evidence.
const { data: rep }  = await backend('reports/generate', {})
```

### Streaming progress (optional)
```ts
const res = await fetch('/api/backend/business/discover', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/event-stream' }, body: JSON.stringify({ location }) })
const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
let buf = ''
for (;;) {
  const { value, done } = await reader.read(); if (done) break
  buf += value
  for (const block of buf.split('\n\n').slice(0, -1)) {
    const event = block.match(/^event: (.+)$/m)?.[1]; const data = block.match(/^data: (.+)$/m)?.[1]
    if (event === 'progress') setStep(JSON.parse(data!).step)          // researching_market, generating_ideas…
    if (event === 'result') setResult(JSON.parse(data!).data)
    if (event === 'error') setError(JSON.parse(data!).error.message)
  }
  buf = buf.slice(buf.lastIndexOf('\n\n') + 2)
}
```

### Errors to handle in the UI
* `401`: show the existing login form.
* `409 PRECONDITION_FAILED`: send the user to the missing step.
* `429`: show "daily limit reached" or "slow down" (`Retry-After`).
* `503 AI_BUSY` / `AI_DISABLED`: show "try again shortly".
* `502` / `504`: show "try again".

The `message` field is always safe to show.

## 4. Mapping from today's frontend flow

| Today (`/api/fa/ai` task) | Backend endpoint |
|---|---|
| `unlock` (5 U's → 5 questions) | `POST /five-us/analyze` → `analysis.followUpQuestions` |
| `advantage` | `POST /advantage/generate` |
| `gaps` + `opportunities` | `POST /business/discover` (ideas + evidence), `POST /jobs/discover` (roles + live listings) |
| `winners` (top picks) | `POST /opportunities/select` (+ `/opportunities/match` for ranking) |
| `/api/fa/portfolio`, `/api/fa/plan` | `POST /portfolio/generate` (job or business variant) |
| `/api/fa/validator` | `POST /validation/run` + `/validation/:id/evidence` |
| `/api/fa/report` | `POST /reports/generate`, `GET /reports` |

The existing `improve` (combine / $0 / skeptic) and resume-PDF parsing have no backend equivalent yet. They stay on the existing routes until they are ported (listed in the README under remaining tasks).

## 5. Data migration

Existing frontend data is in `.data/*.json` on Cloud Run's ephemeral disk, so it may already be partly lost. A one-off import script (sessions → `five_us_responses` and `unfair_advantages`, keyed by the same `u_…` user id) can be written if any of that data still matters.
