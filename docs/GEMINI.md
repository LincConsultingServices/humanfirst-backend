# Gemini integration

Everything goes through [`src/ai/gemini.ts`](../src/ai/gemini.ts) (`GeminiService`). No other module calls Gemini.

## Models

| Env | Default | Used for |
|---|---|---|
| `GEMINI_FAST_MODEL` | `gemini-3.5-flash` | Five U's analysis, job role ideas, research (grounded), report summary |
| `GEMINI_DEEP_MODEL` | `gemini-3.5-flash` | Unfair advantage, business ideas, portfolio, validation |
| `GEMINI_BACKUP_MODEL` | `gemini-3.5-flash-lite` | One last try after the primary model keeps returning 429/5xx/timeouts |

These defaults match the models the HumanFirst frontend already uses. To make the deep stages use a stronger model, set `GEMINI_DEEP_MODEL` (for example a Pro model), but check its price and quota first.

## Calls

* `generateJson({ stage, tier, system, prompt, schema, check })`
  * sends `responseMimeType: application/json` and `responseJsonSchema` (generated from the Zod schema)
  * parses and validates the output with Zod, then runs `check` (domain rules, for example "no invented qualifications")
  * if either fails, asks **once** for a corrected answer, quoting the problem
  * if the second answer also fails, returns `AI_INVALID_OUTPUT` (502) and stores nothing
* `research({ stage, system, query })` uses the `google_search` tool. Sources are read **only** from `groundingMetadata.groundingChunks` (https URLs). The structured stage that follows may cite only those URLs. `splitEvidence()` turns any other "evidence" into an assumption.

## Reliability

| Setting | Default | Behaviour |
|---|---|---|
| `GEMINI_TIMEOUT_MS` / `GEMINI_RESEARCH_TIMEOUT_MS` | 60 s / 90 s | Per attempt. The overall deadline is 2 × this |
| `GEMINI_MAX_RETRIES` | 2 | Retries on 429, 500, 502, 503, 504, network error and timeout only |
| `GEMINI_RETRY_BASE_MS` / `GEMINI_RETRY_MAX_MS` | 500 / 8000 | Full-jitter exponential backoff `random(0, min(max, base·2^n))`. A 429 `RetryInfo.retryDelay` is honoured |
| (none) | | **No retry** on 400, 401, 403, 404. These map to safe 5xx messages (`AI_NOT_CONFIGURED` / `AI_UPSTREAM_ERROR`) |
| `GEMINI_MAX_OUTPUT_TOKENS_FAST/DEEP` | 4096 / 12000 | `maxOutputTokens` per call |
| `GEMINI_MAX_INPUT_CHARS` | 40000 | Longer prompts are refused before any call |

Safety blocks (`promptFeedback.blockReason`, `finishReason` SAFETY/PROHIBITED_CONTENT/BLOCKLIST/SPII) return 422 `AI_BLOCKED`.

## Usage, cost and quotas

* Before each call, `estimate = 2 × chars/4 + 2 × maxOutputTokens` tokens are reserved atomically against the user's daily and monthly budget (Redis Lua). If the reservation would exceed a budget, the request is refused **before** Gemini is called.
* After the call, the reservation is reconciled to the provider's `usageMetadata.totalTokenCount` (prompt, output and thinking). If the provider billed nothing (error status, timeout, abort), the reservation is released.
* Each call writes one `ai_usage_logs` row: user, request id, route, stage, model, prompt/output/thinking/total tokens, reserved tokens, latency, attempts, outcome and HTTP status. It also updates the `usage_daily` roll-up.
* Prometheus metrics: `hfb_ai_calls_total`, `hfb_ai_request_duration_seconds`, `hfb_ai_tokens_total`, `hfb_ai_provider_rate_limited_total`, `hfb_ai_retries_total`, `hfb_ai_in_flight`, `hfb_stage_reuse_total`, `hfb_quota_denied_total`.

## Secrets and data handling

* The key comes only from `GEMINI_API_KEY`. It is sent only in the `x-goog-api-key` header, never in a URL, a log line or a response. Logs keep the provider status and the first 200 characters of the provider error message. Responses to users never include provider text (this is tested).
* Request bodies (people's Five U's) are not logged.
* Prompts live in the source code on the server and are versioned (`PROMPT_VERSION`, stored with each stage row).

## Testing without spending tokens

`tests/helpers/geminiMock.ts` mimics the REST API, including 429 with `RetryInfo`, 5xx, hangs, invalid JSON, safety blocks and grounding sources. Point `GEMINI_BASE_URL` at it (`npm run gemini:mock`).
