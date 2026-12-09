# Human First Backend

The API for the HumanFirst Future Accelerator. It takes a person through: **Five U's → unfair advantage → job and business discovery → opportunity selection → portfolio → validation → final report**. Gemini runs server-side only, PostgreSQL is the system of record, and Redis handles limits and quotas.

The frontend stays in its own repository (`LincConsultingServices/humanfirst`).

| | |
|---|---|
| Stack | TypeScript, Node 24, Fastify 5, Zod 4, PostgreSQL (pg), Redis (ioredis), Gemini REST, pino, prom-client, jose |
| Auth | Reuses the frontend's login. The frontend sends a 60 s single-use EdDSA assertion, and the backend verifies it on every request |
| Docs | [API](docs/API.md) · [Architecture](docs/ARCHITECTURE.md) · [Gemini](docs/GEMINI.md) · [Security](docs/SECURITY.md) · [Deployment](docs/DEPLOYMENT.md) · [Frontend integration](docs/FRONTEND_INTEGRATION.md) · [Testing and load results](docs/TESTING.md) |
| Schema | [`migrations/001_init.sql`](migrations/001_init.sql) |

## Endpoints (`/api/v1`)

| Method | Path | |
|---|---|---|
| POST | `/five-us/analyze` | Five U's analysis + 5 follow-up questions |
| POST | `/advantage/generate` | Unfair advantage, grounded in the user's own words |
| POST | `/jobs/discover` | Live listings (jobs API) labelled separately from AI role ideas |
| POST | `/business/discover` | Business ideas with evidence (cited) kept apart from assumptions |
| POST | `/opportunities/match` | Deterministic ranking (no AI) |
| POST | `/opportunities/select` | Save a pick (also `GET/DELETE /opportunities/selected`) |
| POST | `/portfolio/generate` | Job or business portfolio |
| POST | `/validation/run` | AI assessment (labelled) + `POST /validation/:id/evidence` for real results |
| POST | `/reports/generate` | Final report compiled from stored results |
| GET | `/reports` | Paginated list (also `/reports/:id`) |
| GET | `/usage/summary` | Quotas and usage |
| GET | `/health` | Liveness (`?deep=1` checks DB and Redis) |
| GET/POST | `/admin/ai-kill-switch` | Admin AI kill switch |

## Quick start (local)

```bash
npm ci
npm run dev:postgres        # embedded Postgres on 127.0.0.1:55432 (keep running)
cp .env.example .env        # DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/hfb  REDIS_URL=memory://
npm run assertion:keys      # paste .keys/assertion-public.pem into AUTH_ASSERTION_PUBLIC_KEY
npm run migrate
npm run dev
```
Tests: `TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/hfb_test npm test`. Without `TEST_DATABASE_URL`, the tests start their own embedded Postgres.

## Principles

* Nothing is invented. Verified jobs come only from a jobs API, evidence must cite a search-grounding URL, invented qualifications are rejected, and validation is labelled as AI until the user records real results.
* A completed stage with the same input is never sent to Gemini again.
* Every AI call is bounded by: the kill switch, per-user daily request and token budgets (atomic), global and per-instance concurrency, timeouts, and retries with jitter.
* No secrets in code. See `.env.example`.
