# API reference (v1)

Base path: `/api/v1`. All bodies are JSON (`content-type: application/json`, 64 KB max by default).

## Conventions

| | |
|---|---|
| Auth | `Authorization: Bearer <user assertion>` on every route except `GET /health`. See [FRONTEND_INTEGRATION.md](FRONTEND_INTEGRATION.md). |
| Success | `{ "data": …, "meta": { "requestId": "…", "reused": false } }`. `reused: true` means a stored result was returned and **no Gemini call was made**. |
| Error | `{ "error": { "code": "…", "message": "…", "requestId": "…", "details"?: […] } }`. Messages are safe to show to users. |
| Request id | Send `x-request-id` (8–128 chars `[A-Za-z0-9._:-]`) or one is generated. It is always returned in the `x-request-id` header. |
| Streaming | AI routes accept `Accept: text/event-stream`. The response is SSE: `event: progress` (step names) …, then `event: result` (the same envelope as JSON) or `event: error`. A `: keep-alive` comment is sent every 15 s. |
| Cancellation | Closing the connection aborts the in-flight Gemini request and releases its quota reservation. |
| Regenerate | AI routes accept `"regenerate": true` to force a new generation (it counts against quota). |

### Status codes

| Status | `code` | When |
|---|---|---|
| 200 | | Read, or a stored result was reused |
| 201 | | New result generated and stored |
| 204 | | Deleted |
| 400 | `VALIDATION_FAILED` | Bad body, query or id (`details[]` lists `path` + `message`) |
| 401 | `UNAUTHENTICATED` | Missing, invalid, expired, wrong-audience or replayed assertion |
| 403 | `FORBIDDEN` | Account disabled, or not an admin |
| 404 | `NOT_FOUND` | Not found **or owned by another user** (ownership is never revealed) |
| 409 | `PRECONDITION_FAILED` / `CONFLICT` | An earlier stage is missing / selection limit reached |
| 413 | `PAYLOAD_TOO_LARGE` | Body over `BODY_LIMIT_BYTES` |
| 422 | `AI_BLOCKED` | Gemini safety block on the input |
| 429 | `RATE_LIMITED` / `QUOTA_EXCEEDED` | Per-user, per-IP or per-connection rate limit; daily request, daily token or monthly token budget. `Retry-After` is set |
| 500 | `INTERNAL` | Unexpected error (details are only in the server logs) |
| 502 | `AI_UPSTREAM_ERROR` / `AI_INVALID_OUTPUT` | Gemini failed, or returned output that failed validation twice |
| 503 | `AI_BUSY` / `AI_DISABLED` / `AI_NOT_CONFIGURED` | Concurrency limit or provider rate limit / kill switch / no key. `Retry-After` is set |
| 504 | `AI_TIMEOUT` | Gemini did not answer in time |

Every AI route is protected by: the assertion check, the per-user and per-IP rate limits, the kill switch, the daily request limit, token budgets (reserved before the call and reconciled after it), and the global and per-instance concurrency limits.

---

## Workflow

### POST /five-us/analyze
```json
{ "love": "…", "help": "…", "learned": "…", "survived": "…", "walked": "…", "regenerate": false }
```
Each answer is 2–1500 characters. The field names follow the HumanFirst 5 U's: **love** (Heart), **help** (Hands), **learned** (Head), **survived** (Eyes), **walked** (Feet).
→ `data: { id, version, answers, analysis: { themes[{u, summary, quotes[]}], strengths[], followUpQuestions[5] }, model, createdAt }`.
Quotes are kept only if they appear word-for-word in the user's answer.

### POST /advantage/generate
```json
{ "fiveUsResponseId": "uuid (optional, default latest)", "followUpAnswers": ["…", "…"], "regenerate": false }
```
→ `data: { id, statement, explanation, grounding[{claim, source, quote}], followUpAnswers, model, createdAt }`.
Rejected and re-asked once if it mentions a degree, certificate, licence or years of experience the user never wrote. If it still does, the response is 502 and nothing is stored.

### POST /jobs/discover
```json
{ "advantageId": "uuid (optional)", "location": { "city": "Houston", "region": "TX", "country": "US" }, "keywords": [], "regenerate": false }
```
→ `data: { verified: Job[], aiSuggested: Job[], provider: "adzuna" | null, notice: string | null }`

`Job`: `{ id, kind:"job", sourceType, verified, label, sourceName, sourceUrl, title, company, location, description, whyFit, risk (AI roles only; null for live listings), keywords[], firstStep, salary, postedAt, fetchedAt }`
- `verified_listing`: comes from the job-listings API. It has a real `sourceUrl` and an external id.
- `ai_suggested_role`: an AI role idea. It **never** has a company or URL, and its `label` says it is not a listing.
- With no provider configured, `verified` is empty and `notice` says so.

### POST /business/discover
```json
{ "advantageId": "uuid (optional)", "location": {…}, "constraints": { "budget": "$0", "hoursPerWeek": 10, "notes": "" }, "regenerate": false }
```
→ `data: { opportunities: Business[], sources[{title,url}] }`

`Business`: `{ id, kind:"business", label:"AI-generated idea", title, problem, solution, audience, risk, whyFit, assumptions[], evidence[{claim,url,title}], evidenceNote }`.
`evidence` only contains claims whose URL came back from Google Search grounding. Anything else is moved to `assumptions`.

### POST /opportunities/match
`{ "advantageId"?: uuid, "limit"?: 1-50 }` → a ranked list with a transparent `breakdown` of each score. This route is deterministic and makes **no AI call**.

### POST /opportunities/select
`{ "kind": "job" | "business", "opportunityId": uuid, "rank"?: 1-10 }` → 201 (new) or 200 (rank updated). Up to 10 per user. Audited.

### GET /opportunities/selected · DELETE /opportunities/selected/:id

### POST /portfolio/generate
`{ "selectionId": uuid, "regenerate"?: bool }` → `data: { id, selectionId, variant: "job" | "business", version, label, content, model }`
- The job variant has: headline, summary, advantagePoints, projects[], atsKeywords, skillsToBuild, thirtyDayPlan.
- The business variant has: headline, oneLiner, problem, solution, customer, whyMe, mvp, firstCustomersPlan, thirtyDayPlan, risks, skillsToBuild.

### GET /portfolio/:id

### POST /validation/run
`{ "selectionId": uuid, "regenerate"?: bool }` → `data` contains:
- `status`: `ai_assessed` | `real_world_in_progress` | `real_world_validated` | `real_world_invalidated`
- `aiAssessment`: `{ type: "ai_assessment", disclaimer, summary, scorecard[6]{criterion, score, reason, evidence[]}, keyRisks, assumptionsToTest, experiments, verdict, total, maxTotal }`
- `sources`
- `realWorldValidation`: `{ type: "real_world_evidence", validated, evidence[] }`

### POST /validation/:id/evidence
Records a **real** experiment result entered by the user. The AI never writes here.
```json
{ "experiment": "Posted in parents group", "result": "7 replied, 2 paid", "outcome": "supports|contradicts|inconclusive", "metric": "2 payments", "occurredAt": "ISO date", "markStatus": "real_world_validated (optional)" }
```

### GET /validation/:id

## Business Idea Validator

A conversation with a critical advisor, then a full, versioned validation report. Used by the frontend's validator page.
Validations are private to their owner (another user gets 404).

### POST /validator/ideas
Body `{ title (3-140), description (10-2000), url?, opportunityId? (a business idea from /business/discover), location? }`.
Creates the validation and the advisor's first reply (1 AI request). 201 → `Validation`. If the AI call fails nothing is kept.
`Validation`: `{ id, opportunityId, title, description, url, location, messages[{role,content}], reports[Report], realWorldResults[Result], createdAt, updatedAt }`.

### POST /validator/ideas/:id/messages · /regenerate · /restart
`messages` body `{ content (1-4000) }` adds the founder's message and the advisor's reply. `regenerate` replaces the last advisor reply;
`restart` starts the conversation again. 1 AI request each. Max 60 messages per validation.

### POST /validator/ideas/:id/report
Body `{ title?, description? }` (updates the idea first). Web research, then the report (2 AI requests). 201 → `Validation` with a new version.
`Report`: `{ id, version, title, description, sources, model, createdAt, aiAssessment }`. `aiAssessment` is
`{ type:"ai_assessment", disclaimer, summary, problem, idealCustomer, demand, marketSize{tam,sam,som,assumptions}, competitors[{name,type,notes,verified}],
marketGaps[], valueProposition, businessModel, revenue, costs, failureRisks[], successStrategies[], pivots[], scorecard[9 × {key,label,weight,score,reason,evidence,missing,improvement}],
total (0-100), maxTotal:100, recommendation ("GO" ≥70, "CONDITIONAL GO" ≥50, else "NO-GO"), recommendationReason, verifiedFacts[], assumptions[], missingInfo[], mvp,
requirements[], sevenDayPlan[], thirtyDayPlan[], interviewQuestions[], experiments[{id,experiment,hypothesis,audience,action,expectedEvidence}], nextSteps[], sources[], researchedAt }`.
Grounding: a verified fact must contain a URL that web search returned (otherwise it moves to `assumptions` as "Unconfirmed: …");
a competitor is `verified` only if the research names it. Experiments the founder has recorded results for carry over to the next version with the same id,
and those results are given to the model as founder evidence.

### PUT /validator/ideas/:id/experiments/:experimentId
Body `{ actualResult (≤1500), meaning?, nextAction? }`. The founder's real-world result; no AI. Stored apart from the AI report and returned in `realWorldResults[{type:"real_world_result", experimentId, actualResult, meaning, nextAction, recordedAt}]`. 404 for an experiment not in any report.

### GET /validator/ideas · GET /validator/ideas/:id
List `[{ id, title, reports, latestTotal, updatedAt }]` (newest first, 100 max) · one `Validation`.

### POST /reports/generate
`{ "includeSummary"?: true, "regenerate"?: false }` → the report compiled from stored rows (Five U's, advantage, selections, latest portfolio and validation per selection), plus an optional short AI summary. If the AI is unavailable, the report is still produced with `summary: null` and a `summaryNote`.

### GET /reports?limit=20&cursor=…
Cursor pagination, newest first. → `data[]`, `meta.nextCursor`.

### GET /reports/:id

### GET /five-us/latest · GET /advantage/latest

## Account and system

### GET /usage/summary
→ `{ limits: { dailyRequests, dailyTokens, monthlyTokens: {used, limit, resetsInS} }, aiEnabled, last30Days[], thisMonthByStage[] }`

### GET /health
Liveness, public. `GET /health?deep=1` also checks Postgres and Redis (503 if degraded).

### GET|POST /admin/ai-kill-switch
Header `x-admin-token: <ADMIN_API_TOKEN>`, or an assertion for a user with `role = admin`. Body: `{ "enabled": true, "reason": "…" }`. Audited.

### GET /metrics (outside `/api/v1`)
Prometheus format. Requires `Authorization: Bearer <METRICS_TOKEN>`. Disabled in production if `METRICS_TOKEN` is unset.

## curl example (local)
```bash
TOKEN=$(npx tsx scripts/mint-assertion.ts u_dev_user)
curl -s localhost:8080/api/v1/five-us/analyze -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"love":"Teaching kids to read","help":"Fixing resumes","learned":"Bookkeeping","survived":"Moving countries","walked":"Lagos and Houston"}'
```
Each assertion can be used once. Mint a new one for every request.
