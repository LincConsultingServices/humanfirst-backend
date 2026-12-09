# Architecture

```mermaid
flowchart LR
  B[Browser] -- same-origin, existing hf_fa_user cookie --> F[HumanFirst Next.js frontend<br/>humanfirstbykk.com]
  F -- "verifies cookie server-side, then<br/>Authorization: Bearer EdDSA assertion (60 s, single use)" --> API
  subgraph API[Human First Backend: Fastify on Cloud Run]
    direction TB
    A[auth plugin<br/>sig · iss · aud · exp · jti replay] --> RL[rate limits<br/>edge IP · end-user IP · user]
    RL --> M[workflow modules<br/>five-us → advantage → jobs / business → match / select → portfolio → validation → reports]
    M --> G[GeminiService<br/>kill switch · quota reserve · semaphore · retry+jitter · Zod · usage log]
    M --> J[JobsProvider<br/>Adzuna]
  end
  G -- x-goog-api-key header --> GM[(Gemini API<br/>+ Google Search grounding)]
  J --> AZ[(Adzuna jobs API)]
  API --> PG[(PostgreSQL<br/>Cloud SQL)]
  API --> R[(Redis<br/>Memorystore / Upstash)]
  API --> MON[Cloud Logging · /metrics · alerts]
```

## Why this shape

* **No second login.** The frontend already owns accounts and sessions. The backend trusts only a short-lived assertion that the frontend signs after it verifies its own cookie. The backend holds only the public key, so a backend compromise cannot mint sessions. The assertions are single use (Redis `jti`), so a captured header cannot be replayed.
* **Postgres is the system of record** for profiles and every stage result. Today's frontend stores data as JSON files on Cloud Run's ephemeral disk, which is lost on every restart or redeploy. That is why a database had to be added.
* **Redis holds only shared, short-lived state:** rate-limit windows, quota counters (atomic Lua), the global AI semaphore, the kill switch, assertion `jti`s, and *non-personal* cache (job-board results keyed by query + location). Personal results are reused from Postgres by `(user_id, input_hash)`, never from a shared cache key.
* **Each stage is idempotent.** Inputs are normalised and hashed. A completed stage with the same input returns the stored row (`meta.reused: true`) with **no Gemini call**. `regenerate: true` makes a new version.

## Request lifecycle (AI route)

1. `onRequest`: request id → secure headers → per-connection rate limit.
2. `preHandler`: verify the assertion (signature, issuer, audience, max age, `jti` once), load or create `user_profiles`, return 403 if disabled. Then per-user and per-end-user-IP rate limits.
3. Zod parses the body (400 with field details).
4. The stage loads its inputs **by `user_id`**, so another user's id returns 404.
5. Stored result for the same input hash → return it (200, `reused`).
6. `beginAi()`: kill switch, then reserve 1 daily request (atomic).
7. Each Gemini call: reserve estimated tokens → per-instance slot + Redis global lease → call with timeout, backoff with jitter, backup model → Zod + domain guards (one repair re-ask) → reconcile tokens to `usageMetadata` (or release if unbilled) → `ai_usage_logs` + metrics.
8. Store results (transaction where several rows are written), then return JSON or the SSE `result`.
9. On failure, the daily request reservation is released and the error envelope is returned. A client disconnect aborts the Gemini call.

## Five U's model

The stored and API field names keep the existing HumanFirst model. The spec's Who/What/Where/When/Why wording is not a one-to-one match, so it was not used as field names:

| API field | HumanFirst name | Playbook meaning |
|---|---|---|
| `love` | Heart / Love | what they love doing |
| `help` | Hands / Help | what people come to them for |
| `learned` | Head / Learned | what they have learned or studied |
| `survived` | Eyes / Survived | hardships lived through |
| `walked` | Feet / Walked | places and paths walked |

## Data model

See [`migrations/001_init.sql`](../migrations/001_init.sql). The main relationships:

```mermaid
erDiagram
  user_profiles ||--o{ five_us_responses : has
  five_us_responses ||--o{ unfair_advantages : grounds
  unfair_advantages ||--o{ job_opportunities : yields
  unfair_advantages ||--o{ business_opportunities : yields
  user_profiles ||--o{ selected_opportunities : saves
  job_opportunities ||--o| selected_opportunities : "selected as"
  business_opportunities ||--o| selected_opportunities : "selected as"
  selected_opportunities ||--o{ portfolios : has
  selected_opportunities ||--o{ validation_results : has
  user_profiles ||--o{ generated_reports : has
  user_profiles ||--o{ ai_usage_logs : incurs
  user_profiles ||--o{ audit_logs : acts
```

Every user-owned row has `user_id NOT NULL` + `ON DELETE CASCADE`, timestamps with an `updated_at` trigger, and an index on `(user_id, created_at DESC)`. CHECK constraints enforce that a `verified_listing` has a source URL and external id, that an `ai_suggested_role` has no company or URL, and that a selection references exactly one opportunity.

## Scaling notes

* Stateless instances. All shared state is in Postgres and Redis. Cloud Run `--concurrency=80`, `min-instances=1` (avoids cold starts), and `max-instances` sized against the Postgres connection limit: `max-instances × DB_POOL_MAX` must stay below the Cloud SQL `max_connections`.
* Gemini capacity is capped by `AI_GLOBAL_CONCURRENCY` (all instances) and `AI_INSTANCE_CONCURRENCY`. Requests beyond that wait up to `AI_QUEUE_WAIT_MS`, then get 503 `AI_BUSY` with `Retry-After`. The project's Gemini quota (RPM/TPM) is the real ceiling. Set the global concurrency below it.
