# Testing and load results

## Automated tests (`npm test`)

55 tests in 6 files, all passing (2026-12-09, Windows 11, Node 24, embedded Postgres from the `embedded-postgres` npm package, Redis = ioredis-mock).

| File | Covers |
|---|---|
| `unit.test.ts` | qualification guard, verbatim-quote filter, evidence/assumption split, stable hashing, config safety (no secret echo, prod refuses memory Redis / missing CORS), **atomic quota Lua** (reserve, reconcile, release, 20 parallel reservations never overshoot), global semaphore cap |
| `auth.test.ts` | 401 for missing/malformed/wrong-audience/wrong-issuer/expired/foreign-key/**replayed** assertions, profile creation, 403 disabled user, every workflow route requires auth, admin token / admin role |
| `workflow.test.ts` | full Five U's → report run, labels (verified vs AI roles, evidence vs assumptions, AI assessment vs real-world evidence), **no Gemini call on repeated input**, regenerate, 409 preconditions, field-level 400s, cursor pagination, SSE streaming, verified listings from a provider, provider outage reported honestly |
| `isolation.test.ts` | user B gets 404 for every read/write/select/evidence/delete on user A's data; A still sees it |
| `gemini.test.ts` | retry on 429/503 with RetryInfo, backup model fallback, AI_BUSY without leaking provider text or key, **no retry on 400/401/403**, timeout → 504 with quota released, one-shot JSON repair, invalid output → 502 with tokens charged, safety block → 422, invented-qualification rejection and repair, kill switch (503, stored results still served, audited) |
| `limits-security.test.ts` | per-user / per-connection / per-end-user-IP rate limits with Retry-After, daily request quota, token budget refused before calling Gemini, per-instance concurrency → 503, secure headers, request-id sanitising, CORS allow-list, 413 / non-JSON / malformed JSON, injection-style ids, `/metrics` token, deep health |

Plus `npm audit`: **0 vulnerabilities** (prod and dev), `tsc` strict typecheck clean, compiled server smoke-started (health deep = ok).

## Load test (local, Gemini mocked)

`DATABASE_URL=… npx tsx scripts/load-local.ts --levels 50,250,500,1000 --duration 20 --scenario mixed --mock-delay 1500`

**Setup — read before quoting numbers:** one backend process and the load generator on the **same Windows laptop**, embedded Postgres (pool 20), in-memory Redis, and a **Gemini mock that answers after 1.5 s** (no real tokens). Mix: 20 % new AI generations (`/five-us/analyze` with new input), 80 % reads (stored-result reuse, `/usage/summary`, `/reports`). Default limits: `AI_GLOBAL_CONCURRENCY=40`, `AI_INSTANCE_CONCURRENCY=20`, `AI_QUEUE_WAIT_MS=3000`. 20 s per level after warm-up.

| VUs | req | req/s | avg ms | p50 | p95 | p99 | error rate | AI_BUSY 503 | socket errors | Gemini calls | provider 429 | tokens |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 50 | 1,364 | 68 | 796 | 51 | 4,145 | 4,348 | **0 %** | 0 | 0 | 290 | 0 | 63,800 |
| 250 | 3,425 | 171 | 1,574 | 658 | 6,061 | 7,094 | 14.0 % | 481 | 0 | 260 | 0 | 57,200 |
| 500 | 4,037 | 202 | 2,671 | 1,469 | 8,606 | 11,610 | 27.2 % | 544 | 555 | 247 | 0 | 54,340 |
| 1000 | 8,587 | 429 | 2,584 | 819 | 10,535 | 17,765 | 71.7 % | 519 | 5,640 | 206 | 0 | 45,320 |

(Provider 429s are 0 because the mock never rate-limits; tokens are the mock's fixed 220/call.)

**What this shows**
* Reads (stored results, usage, reports) stay fast at 50 VUs (p50 51 ms). The p95/p99 at every level is dominated by AI calls: 1.5 s of model time **plus queueing for one of the 20 per-instance AI slots**.
* AI capacity is bounded on purpose. One instance completes ≈ 12–15 AI generations/s here; beyond that, requests wait up to 3 s and then get a clean **503 AI_BUSY + Retry-After** instead of piling up. That is the 14 % / 27 % "errors" at 250/500 VUs.
* At 500–1000 VUs the **socket errors** are the single Windows machine running out of local connections/ports (client and server on one host), not application errors; the server stayed up.
* **Not demonstrated:** 1,000 concurrent users on production infrastructure, or 1,000 concurrent real Gemini generations. Real capacity depends on Cloud Run instance count (`max-instances`), Cloud SQL size, and — above all — your Gemini project quota (RPM/TPM). Re-run this script with `--target https://<staging-api> --key <staging private key>` against a staging deployment (use `--scenario read` unless you intend to spend real tokens) to get real numbers.

Raw results: [`load-results/local-mixed.json`](../load-results/local-mixed.json).
