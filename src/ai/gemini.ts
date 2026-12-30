// GeminiService: the ONLY module that talks to Gemini.
// - API key from config, sent only in the x-goog-api-key header (never in URLs, logs or responses)
// - fast/deep/backup models from env
// - structured JSON output (responseJsonSchema from Zod) → Zod validation → one repair re-ask
// - per-attempt timeout + overall deadline, exponential backoff with full jitter
//   (retries only on 429/5xx/network/timeout; never on 400/401/403/404)
// - quota reservation → reconciliation with provider usageMetadata, release on unbilled failure
// - every call recorded in ai_usage_logs + Prometheus metrics
import type { FastifyBaseLogger } from 'fastify'
import { z } from 'zod'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { AppError } from '../lib/errors.js'
import type { Metrics } from '../lib/metrics.js'
import { estimateTokens, sleep } from '../lib/util.js'
import type { AiLimits, Budget, QuotaReservation, SpendReservation } from './limits.js'

export type AiCtx = { userId: string; budget: Budget; requestId: string; route: string; signal?: AbortSignal }
export type Tier = 'fast' | 'deep'
export type Usage = { prompt: number; output: number; thinking: number; total: number }
export type Outcome = 'ok' | 'timeout' | 'rate_limited' | 'upstream_error' | 'invalid_output' | 'blocked' | 'aborted' | 'auth_error' | 'bad_request'

type GeminiResponse = {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] }
    finishReason?: string
    groundingMetadata?: { webSearchQueries?: string[]; groundingChunks?: { web?: { uri?: string; title?: string } }[] }
  }[]
  promptFeedback?: { blockReason?: string }
  modelVersion?: string
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number }
  error?: { code?: number; message?: string; status?: string; details?: { '@type'?: string; retryDelay?: string }[] }
}

class ProviderFailure extends Error {
  constructor(
    readonly outcome: Outcome,
    readonly httpStatus: number | null,
    readonly billed: boolean,
  ) {
    super(outcome)
  }
}

const RETRYABLE = new Set([429, 500, 502, 503, 504])
/** A call that timed out or was cancelled may still be billed; Google does not say. Its answer is counted as this share of the longest possible one. */
const UNSEEN_ANSWER_SHARE = 1 / 3
const ZERO: Usage = { prompt: 0, output: 0, thinking: 0, total: 0 }
const addUsage = (a: Usage, b: Usage): Usage => ({ prompt: a.prompt + b.prompt, output: a.output + b.output, thinking: a.thinking + b.thinking, total: a.total + b.total })

export function jsonSchemaOf(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { target: 'draft-2020-12', unrepresentable: 'any' }) as Record<string, unknown>
  delete js.$schema
  return js
}

const SIZE_KEYWORDS = new Set(['minLength', 'maxLength', 'minItems', 'maxItems'])

/**
 * The same schema without length/count limits. Gemini refuses large schemas whose limits make
 * "too many states"; the full Zod schema still validates the answer on our side (with a repair re-ask).
 */
export function withoutSizeLimits(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutSizeLimits)
  if (!node || typeof node !== 'object') return node
  return Object.fromEntries(Object.entries(node as Record<string, unknown>).filter(([k]) => !SIZE_KEYWORDS.has(k)).map(([k, v]) => [k, withoutSizeLimits(v)]))
}

function parseJsonText(text: string): unknown {
  const t = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  return JSON.parse(t)
}

/** Cuts texts and lists that are longer than the schema allows, at a word boundary, instead of failing a whole long answer. */
export function parseTrimmed<S extends z.ZodType>(schema: S, data: unknown) {
  const copy = structuredClone(data)
  let r = schema.safeParse(copy)
  // Zod reports a long list only once its items are valid, so nested limits need more than one pass.
  for (let pass = 0; pass < 4 && !r.success && r.error.issues.some((i) => i.code === 'too_big'); pass++) {
    trimPass(copy, r.error.issues)
    r = schema.safeParse(copy)
  }
  return r
}

function trimPass(copy: unknown, issues: readonly z.core.$ZodIssue[]) {
  for (const i of issues) {
    if (i.code !== 'too_big' || !i.path.length) continue
    const parent = i.path.slice(0, -1).reduce<any>((o, k) => o?.[k], copy)
    const last = i.path[i.path.length - 1]
    const v = parent?.[last]
    const max = Number(i.maximum)
    if (typeof v === 'string') parent[last] = `${v.slice(0, max - 1).replace(/\s+\S*$/, '')}…`
    else if (Array.isArray(v)) parent[last] = v.slice(0, max)
  }
}

export class GeminiService {
  constructor(
    private readonly config: Config,
    private readonly db: Db,
    private readonly limits: AiLimits,
    private readonly metrics: Metrics,
    private readonly log: FastifyBaseLogger,
  ) {}

  modelFor(tier: Tier) {
    return (tier === 'deep' ? this.config.GEMINI_DEEP_MODEL : this.config.GEMINI_FAST_MODEL) || this.config.GEMINI_MODEL
  }

  /** Structured generation validated against `schema`. `check` adds domain rules (return a problem string to force one repair). */
  async generateJson<S extends z.ZodType>(opts: {
    ctx: AiCtx
    stage: string
    tier: Tier
    system: string
    prompt: string
    schema: S
    maxOutputTokens?: number
    thinking?: 'low' | 'medium' | 'high'
    check?: (data: z.infer<S>) => string | null
    /** Quality rules: a problem triggers one rewrite, but the rewrite is accepted even if it still falls short. */
    softCheck?: (data: z.infer<S>) => string | null
    /** Send the schema to Gemini without length/count limits (for very large schemas). Zod still enforces them. */
    looseSchema?: boolean
    /** Per-attempt timeout for unusually long answers; defaults to GEMINI_TIMEOUT_MS. */
    timeoutMs?: number
  }): Promise<{ data: z.infer<S>; model: string; usage: Usage; usageLogId: string | null }> {
    const maxOut = opts.maxOutputTokens ?? (opts.tier === 'deep' ? this.config.GEMINI_MAX_OUTPUT_TOKENS_DEEP : this.config.GEMINI_MAX_OUTPUT_TOKENS_FAST)
    const system = `Task: ${opts.stage}\n${opts.system}`
    const full = jsonSchemaOf(opts.schema)
    const responseJsonSchema = opts.looseSchema ? (withoutSizeLimits(full) as Record<string, unknown>) : full
    const contents: { role: 'user' | 'model'; parts: { text: string }[] }[] = [{ role: 'user', parts: [{ text: opts.prompt }] }]

    return this.run(opts.ctx, opts.stage, opts.tier, system.length + opts.prompt.length, maxOut * 2, async (call) => {
      let lastProblem = ''
      let usable: z.infer<S> | null = null // honest first answer with only a style problem: better than an error if the rewrite fails
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await call({
          systemInstruction: { parts: [{ text: system }] },
          contents,
          generationConfig: {
            responseMimeType: 'application/json',
            responseJsonSchema,
            maxOutputTokens: maxOut,
            thinkingConfig: { thinkingLevel: opts.thinking ?? (opts.tier === 'deep' ? 'medium' : 'low') },
          },
        }, opts.timeoutMs ?? this.config.GEMINI_TIMEOUT_MS)
        const text = textOf(res)
        let problem: string
        try {
          const raw = parseJsonText(text)
          // Gemini was not told the limits of a loose schema, so a slightly long text is trimmed, not rejected.
          const parsed = opts.looseSchema ? parseTrimmed(opts.schema, raw) : opts.schema.safeParse(raw)
          if (parsed.success) {
            const hard = opts.check?.(parsed.data) ?? null
            const style = !hard && attempt === 0 ? (opts.softCheck?.(parsed.data) ?? null) : null
            if (!hard && !style) return parsed.data
            if (style) usable = parsed.data
            problem = (hard ?? style)!
          } else {
            problem = parsed.error.issues.slice(0, 4).map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ')
          }
        } catch {
          problem = res.candidates?.[0]?.finishReason === 'MAX_TOKENS' ? 'the JSON was cut off; be more concise' : 'the reply was not valid JSON'
        }
        lastProblem = problem
        this.log.warn({ stage: opts.stage, attempt, problem: problem.slice(0, 300) }, 'ai output rejected')
        if (attempt === 0) {
          contents.push({ role: 'model', parts: [{ text: text.slice(0, 20_000) || '{}' }] })
          contents.push({ role: 'user', parts: [{ text: `Your previous reply was rejected: ${problem}. Reply again with the complete corrected JSON only. Use only facts the user gave.` }] })
        }
      }
      if (usable) return usable
      throw Object.assign(new ProviderFailure('invalid_output', 200, true), { problem: lastProblem })
    })
  }

  /** Google Search grounded research. Sources are taken ONLY from the provider's grounding metadata. */
  async research(opts: { ctx: AiCtx; stage: string; system: string; query: string; maxOutputTokens?: number }) {
    const maxOut = opts.maxOutputTokens ?? 6_000
    const system = `Task: ${opts.stage}\n${opts.system}`
    return this.run(opts.ctx, opts.stage, 'fast', system.length + opts.query.length, maxOut * 2, async (call) => {
      const res = await call({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: opts.query }] }],
        tools: [{ google_search: {} }],
        generationConfig: { maxOutputTokens: maxOut, thinkingConfig: { thinkingLevel: 'low' } },
      }, this.config.GEMINI_RESEARCH_TIMEOUT_MS)
      const sources = new Map<string, { title: string; url: string }>()
      for (const c of res.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []) {
        const url = c.web?.uri
        if (url && /^https:\/\//.test(url)) sources.set(url, { title: (c.web?.title || url).slice(0, 300), url })
      }
      return { notes: textOf(res).slice(0, 30_000), sources: [...sources.values()].slice(0, 25) }
    }, this.config.SEARCH_RESERVE_PER_CALL)
  }

  // ---------------------------------------------------------------- internals

  /** Shared envelope: kill switch → token reservation → concurrency slot → work → reconcile/release → usage log. */
  private async run<T>(
    ctx: AiCtx,
    stage: string,
    tier: Tier,
    inputChars: number,
    outputBudget: number,
    work: (call: (body: Record<string, unknown>, timeoutMs: number) => Promise<GeminiResponse>) => Promise<T>,
    searchesReserved = 0,
  ): Promise<{ data: T; model: string; usage: Usage; usageLogId: string | null }> {
    if (inputChars > this.config.GEMINI_MAX_INPUT_CHARS) throw new AppError('VALIDATION_FAILED', 'Your input is too long. Please shorten it and try again.')
    await this.limits.assertAiEnabled()
    const inputTokens = estimateTokens(inputChars)
    const estimate = inputTokens * 2 + outputBudget
    const reservation: QuotaReservation = await this.limits.reserve(ctx.budget, 0, estimate)
    let spend: SpendReservation
    try {
      spend = await this.limits.reserveSpend(ctx.budget.tier, this.limits.costMicro(inputTokens * 2, outputBudget, searchesReserved), searchesReserved)
    } catch (e) {
      await this.limits.release(reservation, { requests: false })
      throw e
    }
    const unseen = { calls: 0, input: inputTokens, output: Math.ceil((outputBudget / 2) * UNSEEN_ANSWER_SHARE) }
    let searches = 0

    let usage = ZERO
    let attempts = 0
    let model = this.modelFor(tier)
    let billed = false
    const started = performance.now()
    let outcome: Outcome = 'ok'
    let httpStatus: number | null = null
    try {
      const data = await this.limits.withSlot(
        () =>
          work(async (body, timeoutMs) => {
            const r = await this.callWithRetry(model, body, timeoutMs, ctx.signal, (n, m) => {
              attempts += n
              model = m
            }, () => unseen.calls++)
            billed = true
            usage = addUsage(usage, usageOf(r))
            const g = r.candidates?.[0]?.groundingMetadata
            searches += g?.webSearchQueries?.length ?? (g?.groundingChunks?.length ? 1 : 0)
            // Google can route a retired model name to a newer model. Never let that go unnoticed.
            if (r.modelVersion && r.modelVersion.replace(/-\d+$/, '') !== model.replace(/-\d+$/, '')) this.log.warn({ provider: 'gemini', requested: model, served: r.modelVersion, stage }, 'gemini served a different model')
            this.checkBlocked(r)
            return r
          }),
        ctx.signal,
      )
      return { data, model, usage, usageLogId: await this.finish(ctx, stage, model, usage, estimate, started, attempts, 'ok', 200, reservation, true, spend, unseen, searches) }
    } catch (e) {
      if (e instanceof ProviderFailure) {
        outcome = e.outcome
        httpStatus = e.httpStatus
        billed = billed || e.billed
      } else if (e instanceof AppError) {
        outcome = e.code === 'REQUEST_ABORTED' ? 'aborted' : e.code === 'AI_BLOCKED' ? 'blocked' : 'upstream_error'
        if (e.code === 'AI_BUSY' || e.code === 'AI_DISABLED') {
          await this.limits.release(reservation, { requests: false })
          await this.limits.settleSpend(spend, 0, 0)
          throw e
        }
      } else {
        outcome = 'upstream_error'
      }
      await this.finish(ctx, stage, model, usage, estimate, started, attempts, outcome, httpStatus, reservation, billed, spend, unseen, searches)
      throw this.toAppError(e, outcome)
    }
  }

  private async finish(
    ctx: AiCtx, stage: string, model: string, usage: Usage, reserved: number, started: number,
    attempts: number, outcome: Outcome, httpStatus: number | null, reservation: QuotaReservation, billed: boolean,
    spend: SpendReservation, unseen: { calls: number; input: number; output: number }, searches: number,
  ): Promise<string | null> {
    const latency = Math.round(performance.now() - started)
    // Tokens: charge what the provider reported. If nothing was billed, give the reservation back.
    // Someone who cancels mid-answer still pays for it; a provider timeout only counts towards the service's spend.
    const cancelled = outcome === 'aborted' && unseen.calls > 0 ? unseen.input + unseen.output : 0
    const charged = (billed ? usage.total : 0) + cancelled
    if (charged > 0) await this.limits.reconcile(reservation, charged).catch(() => {})
    else await this.limits.release(reservation, { requests: false }).catch(() => {})

    const answered = usage.output + usage.thinking
    const searched = searches || (unseen.calls ? spend.searches : 0)
    const micro = this.limits.costMicro(Math.max(usage.prompt, usage.total - answered) + unseen.calls * unseen.input, answered + unseen.calls * unseen.output, searched)
    await this.limits.settleSpend(spend, micro, searched).catch(() => {})
    this.metrics.aiSpend.inc({ stage, tier: ctx.budget.tier }, micro / 1e6)
    if (searched) this.metrics.aiSearches.inc({ stage }, searched)

    this.metrics.aiCalls.inc({ stage, model, outcome })
    this.metrics.aiDuration.observe({ stage, model, outcome }, latency / 1000)
    if (usage.total) {
      this.metrics.aiTokens.inc({ stage, model, kind: 'prompt' }, usage.prompt)
      this.metrics.aiTokens.inc({ stage, model, kind: 'output' }, usage.output)
      this.metrics.aiTokens.inc({ stage, model, kind: 'thinking' }, usage.thinking)
    }
    try {
      const r = await this.db.query<{ id: string }>(
        `INSERT INTO ai_usage_logs (user_id, request_id, route, stage, model, prompt_tokens, output_tokens, thinking_tokens, total_tokens, reserved_tokens, latency_ms, attempts, outcome, http_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [ctx.userId, ctx.requestId, ctx.route, stage, model, usage.prompt, usage.output, usage.thinking, usage.total, reserved, latency, Math.max(1, attempts), outcome, httpStatus],
      )
      if (usage.total) {
        await this.db.query(
          `INSERT INTO usage_daily (user_id, day, requests, tokens) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 0, $2)
           ON CONFLICT (user_id, day) DO UPDATE SET tokens = usage_daily.tokens + EXCLUDED.tokens`,
          [ctx.userId, usage.total],
        )
      }
      return r.rows[0]?.id ?? null
    } catch (e) {
      this.log.error({ err: e instanceof Error ? e.message : String(e) }, 'failed to record ai usage')
      return null
    }
  }

  private checkBlocked(r: GeminiResponse) {
    const reason = r.candidates?.[0]?.finishReason
    if (r.promptFeedback?.blockReason || reason === 'SAFETY' || reason === 'PROHIBITED_CONTENT' || reason === 'BLOCKLIST' || reason === 'SPII') {
      throw new ProviderFailure('blocked', 200, true)
    }
  }

  private toAppError(e: unknown, outcome: Outcome): AppError {
    if (e instanceof AppError) return e
    switch (outcome) {
      case 'timeout':
        return new AppError('AI_TIMEOUT', 'The AI took too long to answer. Please try again.', { cause: e })
      case 'rate_limited':
        return new AppError('AI_BUSY', 'The AI is busy right now. Please try again in a moment.', { cause: e, retryAfterS: 20 })
      case 'invalid_output':
        return new AppError('AI_INVALID_OUTPUT', 'The AI response could not be used. Please try again.', { cause: e })
      case 'blocked':
        return new AppError('AI_BLOCKED', 'The AI could not help with that input. Please rephrase and try again.', { cause: e })
      case 'aborted':
        return new AppError('REQUEST_ABORTED', 'Request cancelled.', { cause: e })
      case 'auth_error':
        return new AppError('AI_NOT_CONFIGURED', 'AI is temporarily unavailable.', { cause: e })
      default:
        return new AppError('AI_UPSTREAM_ERROR', 'The AI service had a problem. Please try again.', { cause: e })
    }
  }

  /** One logical request: retries with full-jitter backoff on the primary model, then one try on the backup model. */
  private async callWithRetry(
    primary: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    onAttempt: (n: number, model: string) => void,
    onUnseen: () => void,
  ): Promise<GeminiResponse> {
    const deadline = Date.now() + timeoutMs * 2
    const backup = this.config.GEMINI_BACKUP_MODEL
    const plan = Array.from({ length: this.config.GEMINI_MAX_RETRIES + 1 }, () => primary)
    if (backup && backup !== primary) plan.push(backup)

    let last: ProviderFailure = new ProviderFailure('upstream_error', null, false)
    for (let i = 0; i < plan.length; i++) {
      const model = plan[i]
      const remaining = deadline - Date.now()
      if (remaining <= 250) break
      onAttempt(1, model)
      const res = await this.attempt(model, body, Math.min(timeoutMs, remaining), signal)
      if ('data' in res) return res.data
      last = res.failure
      if (res.unseen) onUnseen()
      if (last.outcome === 'aborted') throw last
      const retryable = last.outcome === 'timeout' || last.outcome === 'rate_limited' || last.outcome === 'upstream_error'
      if (!retryable) throw last
      if (i < plan.length - 1) {
        this.metrics.aiRetries.inc({ model, reason: last.outcome })
        const exp = Math.min(this.config.GEMINI_RETRY_MAX_MS, this.config.GEMINI_RETRY_BASE_MS * 2 ** i)
        const wait = Math.max(Math.random() * exp, res.retryAfterMs ?? 0)
        if (Date.now() + wait >= deadline) break
        try {
          await sleep(Math.min(wait, this.config.GEMINI_RETRY_MAX_MS), signal)
        } catch {
          throw new ProviderFailure('aborted', null, false)
        }
      }
    }
    throw last
  }

  private async attempt(
    model: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ data: GeminiResponse } | { failure: ProviderFailure; retryAfterMs?: number; unseen?: boolean }> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    let res: Response
    try {
      res = await fetch(`${this.config.GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.config.GEMINI_API_KEY ?? '' },
        body: JSON.stringify(body),
        signal: combined,
      })
    } catch {
      if (signal?.aborted) return { failure: new ProviderFailure('aborted', null, false), unseen: true }
      // Timeout or network error. A timed-out request may still be billed: `unseen` counts it towards the daily spend.
      return { failure: new ProviderFailure('timeout', null, false), unseen: timeout.aborted }
    }
    let data: GeminiResponse
    try {
      data = (await res.json()) as GeminiResponse
    } catch {
      if (signal?.aborted) return { failure: new ProviderFailure('aborted', null, false), unseen: true }
      data = {}
    }
    if (res.ok) return { data }

    const msg = (data.error?.message ?? res.statusText ?? '').slice(0, 200)
    this.log.warn({ provider: 'gemini', model, status: res.status, providerStatus: data.error?.status, msg }, 'gemini request failed')
    if (res.status === 429) {
      this.metrics.aiProvider429.inc({ model })
      const delay = data.error?.details?.find((d) => d.retryDelay)?.retryDelay
      const retryAfterMs = delay && /^\d+(\.\d+)?s$/.test(delay) ? Math.round(parseFloat(delay) * 1000) : undefined
      return { failure: new ProviderFailure('rate_limited', 429, false), retryAfterMs }
    }
    if (RETRYABLE.has(res.status)) return { failure: new ProviderFailure('upstream_error', res.status, false) }
    if (res.status === 401 || res.status === 403) return { failure: new ProviderFailure('auth_error', res.status, false) }
    return { failure: new ProviderFailure('bad_request', res.status, false) }
  }
}

function textOf(r: GeminiResponse) {
  return (r.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim()
}

function usageOf(r: GeminiResponse): Usage {
  const u = r.usageMetadata ?? {}
  const prompt = u.promptTokenCount ?? 0
  const output = u.candidatesTokenCount ?? 0
  const thinking = u.thoughtsTokenCount ?? 0
  return { prompt, output, thinking, total: u.totalTokenCount ?? prompt + output + thinking }
}
