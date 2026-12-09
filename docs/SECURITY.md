# Security

## Authentication and authorization

* **Identity source:** the existing HumanFirst frontend (email + password with scrypt, signed `hf_fa_user` cookie). The backend never sees passwords or cookies.
* **Assertion:** an EdDSA (Ed25519) JWT with these claims:
  * `iss = humanfirst-web`, `aud = human-first-backend`
  * `sub` = frontend user id
  * `jti` (random), `iat`, `exp` (60 s)
  * optional `email`, `name`, and `cip` (the end user's IP)
* **The backend checks:** the signature (public key only), the algorithm allow-list (`EdDSA`), issuer, audience, max age (`AUTH_ASSERTION_MAX_AGE_S`), a 5 s clock tolerance, and **single use** (`jti` is stored in Redis with `SET NX`). Any failure returns 401.
* `user_profiles.disabled_at` returns 403. Admin routes need `role = admin` or `ADMIN_API_TOKEN`, compared in constant time.
* **Authorization:** every query is scoped `WHERE user_id = $me`. Ids that belong to someone else return **404**, so their existence is not revealed. Tests cover reads, writes, selection, evidence and deletion across users.
* **CSRF:** the backend accepts no cookies, and auth is an explicit `Authorization` header, so classic CSRF does not apply. The browser only calls the frontend (same origin). The frontend's existing SameSite=Lax cookie protects its proxy route. Adding an Origin check to that route is recommended in the integration guide.

## Abuse and cost controls (all configurable)

| Control | Env | Default |
|---|---|---|
| Per-connection IP rate limit (pre-auth) | `RATE_LIMIT_EDGE_PER_MIN` | 1200/min |
| Per end-user IP (signed `cip` claim) | `RATE_LIMIT_IP_PER_MIN` | 120/min |
| Per user | `RATE_LIMIT_USER_PER_MIN` | 60/min |
| Body size | `BODY_LIMIT_BYTES` | 64 KB |
| Daily AI requests per user | `QUOTA_DAILY_REQUESTS` | 100 |
| Daily / monthly tokens per user | `QUOTA_DAILY_TOKENS` / `QUOTA_MONTHLY_TOKENS` | 200k / 2M |
| Global AI concurrency (all instances) | `AI_GLOBAL_CONCURRENCY` | 40 |
| Per-instance AI concurrency | `AI_INSTANCE_CONCURRENCY` | 20 |
| Kill switch | `AI_KILL_SWITCH` env, or `POST /admin/ai-kill-switch` | off |
| Max selections per user | (code) | 10 |
| Max real-world evidence entries | (code) | 50 per validation |

Quota reservation is atomic (a Lua script checks and increments all three counters in one step). Tests show 20 parallel reservations never overshoot the budget.

## HTTP hardening

* Helmet: HSTS (1 year, includeSubDomains), `X-Content-Type-Options: nosniff`, `default-src 'none'` CSP, `frame-ancestors 'none'`, same-site CORP, no `X-Powered-By`.
* CORS: exact-match allow-list (`CORS_ORIGINS`, required in production), no credentials, limited methods and headers.
* `Cache-Control: no-store` on every response.
* JSON only. Malformed JSON gives 400, an oversized body gives 413.
* Inputs are validated with Zod, and ids must be UUIDs. All SQL is parameterised (an injection-style test is included).
* Error responses carry a code, a safe message and a request id. Stack traces and provider messages stay in logs.

## Secrets and logging

* All secrets come from env vars, which in production are Secret Manager references. `.env`, `.env.*`, `.keys/` and `*.pem` are gitignored. `.env.example` contains placeholders only.
* Pino redaction: `authorization`, `cookie`, `x-admin-token`, `x-goog-api-key`, and any `apiKey`/`password`/`token` fields. Query-string `key`/`token`/`app_key` values are masked in logged URLs.
* Request bodies (people's answers) are not logged. Audit logs store a one-way hash of the IP, never the raw IP.
* Config errors list variable names only, never values.

## Data integrity rules (no fabrication)

* Quotes about the user are kept only if they appear verbatim in the user's text.
* A qualification guard rejects output that mentions degrees, certifications, licences or years of experience the user never wrote. The model gets one repair attempt, then the request fails (nothing is stored).
* Job vacancies come only from the jobs API (`verified_listing`, enforced by a DB CHECK). AI role ideas cannot carry a company or URL (DB CHECK).
* Business and validation evidence must cite a URL returned by search grounding. Everything else becomes an assumption.
* Validation status becomes `real_world_*` only through the user's own `POST /validation/:id/evidence`.

## Audit log

`audit_logs` records: opportunity select and unselect, real-world evidence recorded, and admin kill-switch changes (actor type, user, request id, IP hash, metadata). AI calls are recorded in `ai_usage_logs`. Quota and rate-limit denials are counted in `hfb_quota_denied_total`.

## Checks run

* `npm audit`: 0 known vulnerabilities at the time of writing (also runs in CI).
* Tests: see [TESTING.md](TESTING.md).

## Known gaps / recommendations

* The frontend's own session cookie lasts 180 days and cannot be revoked server-side. Moving frontend sessions into Postgres with revocation is recommended (Phase 9 follow-up).
* Rotate the assertion key pair by deploying a new public key first, then the new private key. Supporting two public keys at once (`kid`) is a small follow-up if you need zero-downtime rotation.
* Put Cloud Armor (or another WAF) in front of the service for volumetric DDoS protection. The in-app limits are not a DDoS defence.
