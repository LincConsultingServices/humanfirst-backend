// A local stand-in for the Gemini REST API, used by tests and load tests so no real
// tokens are spent. It answers by the "Task: <stage>" line every request starts with,
// and builds outputs from the prompt so quote/evidence guards pass.
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export type Behavior =
  | { kind: 'ok' }
  | { kind: 'status'; status: number; retryDelay?: string }
  | { kind: 'hang'; ms: number }
  | { kind: 'invalid_json' }
  | { kind: 'blocked' }
  | { kind: 'custom'; body: unknown }

export type MockCall = { model: string; stage: string; apiKeyPresent: boolean; at: number }

const U = ['love', 'help', 'learned', 'survived', 'walked'] as const

function sections(prompt: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of prompt.matchAll(/### (\w+) — [^\n]*\n([^#]+)/g)) out[m[1]] = m[2].trim()
  return out
}
const firstWords = (s: string, n = 3) => s.split(/\s+/).slice(0, n).join(' ')
const sourcesIn = (prompt: string) => [...prompt.matchAll(/\[\d+\] (https:\/\/\S+)/g)].map((m) => m[1])

export function outputFor(stage: string, system: string, prompt: string): unknown {
  const sec = sections(prompt)
  const quote = (k: string) => firstWords(sec[k] ?? prompt.split('\n').find((l) => l.trim().length > 10) ?? 'I help people')
  const src = sourcesIn(prompt)
  switch (stage) {
    case 'five_us_analysis':
      return {
        themes: U.map((u) => ({ u, summary: `A clear theme in ${u}.`, quotes: [quote(u)] })),
        strengths: ['Listening', 'Teaching', 'Resilience'],
        followUpQuestions: Array.from({ length: 5 }, (_, i) => `Follow-up question number ${i + 1} about your story?`),
      }
    case 'unfair_advantage': {
      const words = prompt.match(/### love — [^\n]*\n([^\n]+)/)?.[1] ?? ''
      const help = prompt.match(/### help — [^\n]*\n([^\n]+)/)?.[1] ?? ''
      return {
        statement: 'My unfair advantage is combining what I love with how I help people.',
        explanation: 'This combination of lived experience and helping others is rare in my community.',
        grounding: [
          { claim: 'Loves this work', source: 'love', quote: firstWords(words) },
          { claim: 'People ask for help', source: 'help', quote: firstWords(help) },
        ],
      }
    }
    case 'job_roles':
      return {
        roles: [
          { title: 'Community Program Coordinator', whyFit: 'You help people and organise them.', searchQuery: 'program coordinator', risk: 'Low', keywords: ['program coordination', 'community outreach'], firstStep: 'Plan one free reading hour at the library and write up how it went.' },
          { title: 'Customer Success Associate', whyFit: 'People come to you for help.', searchQuery: 'customer success', risk: 'Neutral', keywords: ['customer support'], firstStep: 'Write a one-page guide that answers the questions neighbours ask you most.' },
          { title: 'Peer Mentor', whyFit: 'Your story helps others.', searchQuery: 'peer mentor', risk: 'Low', keywords: [], firstStep: 'Write down your own story as a short talk you could give to new arrivals.' },
        ],
      }
    case 'business_ideas':
      return {
        opportunities: [
          {
            title: 'Neighbourhood tutoring circle', problem: 'Parents nearby cannot find affordable help.', solution: 'Small group sessions run from a library.', audience: 'Local parents', risk: 'Low',
            whyFit: 'You love teaching.', assumptions: ['Parents will pay a small fee'],
            evidence: [...(src[0] ? [{ claim: 'Demand exists locally', sourceUrl: src[0] }] : []), { claim: 'Made-up statistic', sourceUrl: 'https://not-a-real-source.example/fake' }],
          },
          { title: 'Resume clinic', problem: 'Job seekers struggle with resumes.', solution: 'Weekly drop-in clinic.', audience: 'Job seekers', risk: 'Neutral', whyFit: 'People ask you for help.', assumptions: [], evidence: [] },
        ],
      }
    case 'portfolio_job':
      return {
        headline: 'Helper and organiser', summary: 'Someone people come to for help, with a story of resilience.', advantagePoints: ['Listens well', 'Organises people'],
        projects: [{ title: 'Pilot program', problem: 'No support group', build: 'A 4-week pilot', steps: ['Plan', 'Run'], shows: 'Initiative' }],
        atsKeywords: ['coordination'], skillsToBuild: ['Spreadsheets'], thirtyDayPlan: ['Week 1', 'Week 2', 'Week 3'],
      }
    case 'portfolio_business':
      return {
        headline: 'Tutoring circle', oneLiner: 'Affordable small-group tutoring', problem: 'Parents need affordable help.', solution: 'Group sessions in the library.', customer: 'Local parents',
        whyMe: 'I love teaching and people come to me for help.', mvp: 'One free trial session.', firstCustomersPlan: ['Ask 10 parents', 'Run a trial'], thirtyDayPlan: ['W1', 'W2', 'W3'],
        risks: [{ risk: 'Low turnout', mitigation: 'Partner with school' }], skillsToBuild: ['Marketing'],
      }
    case 'validation_job':
    case 'validation_business': {
      const crit = system.match(/in this order: ([^.]+)\./)?.[1]?.split(', ') ?? []
      return {
        summary: 'This looks worth testing with real people before investing.',
        scorecard: crit.map((c, i) => ({ criterion: c, score: 5 + (i % 3), reason: 'Based on the inputs.', evidence: i === 0 && src[0] ? [{ claim: 'Some demand found', sourceUrl: src[0] }] : [] })),
        keyRisks: [{ risk: 'Unclear demand', severity: 'Medium', mitigation: 'Talk to 10 people' }],
        assumptionsToTest: ['People will pay'],
        experiments: [
          { hypothesis: 'Parents want this', action: 'Post in local group', successSignal: '5 replies', effort: 'days' },
          { hypothesis: 'They will pay', action: 'Offer a paid trial', successSignal: '2 payments', effort: 'weeks' },
        ],
        verdict: 'needs_evidence',
      }
    }
    case 'report_summary':
      return { summary: 'You have a clear advantage and two paths worth testing.', nextSteps: ['Talk to 5 people', 'Run one experiment', 'Update your portfolio'] }
    default:
      return {}
  }
}

export async function startGeminiMock(opts: { port?: number; delayMs?: number } = {}) {
  const queue: Behavior[] = []
  const calls: MockCall[] = []
  let defaultBehavior: Behavior = { kind: 'ok' }
  let delayMs = opts.delayMs ?? 0

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      const model = decodeURIComponent(req.url?.match(/models\/([^:]+):generateContent/)?.[1] ?? 'unknown')
      let body: { systemInstruction?: { parts?: { text?: string }[] }; contents?: { parts?: { text?: string }[] }[]; tools?: unknown[] } = {}
      try {
        body = JSON.parse(raw)
      } catch {
        /* ignore */
      }
      const system = body.systemInstruction?.parts?.[0]?.text ?? ''
      const stage = system.match(/^Task: (\S+)/)?.[1] ?? 'unknown'
      const prompt = body.contents?.[0]?.parts?.map((p) => p.text ?? '').join('\n') ?? ''
      calls.push({ model, stage, apiKeyPresent: !!req.headers['x-goog-api-key'], at: Date.now() })
      const b = queue.shift() ?? defaultBehavior
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
      const send = (status: number, payload: unknown) => {
        if (res.destroyed) return
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      const usageMetadata = { promptTokenCount: 120, candidatesTokenCount: 80, thoughtsTokenCount: 20, totalTokenCount: 220 }
      switch (b.kind) {
        case 'status':
          return send(b.status, { error: { code: b.status, status: 'ERR', message: `mock status ${b.status} key=SHOULD-NOT-LEAK`, details: b.retryDelay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: b.retryDelay }] : [] } })
        case 'hang':
          await new Promise((r) => setTimeout(r, b.ms))
          return send(200, {})
        case 'invalid_json':
          return send(200, { candidates: [{ content: { parts: [{ text: '{"not": "what you asked for"' }] }, finishReason: 'STOP' }], usageMetadata })
        case 'blocked':
          return send(200, { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 50, totalTokenCount: 50 } })
        case 'custom':
          return send(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(b.body) }] }, finishReason: 'STOP' }], usageMetadata })
      }
      if (body.tools?.length) {
        return send(200, {
          candidates: [{
            content: { parts: [{ text: 'Research notes: there is some local demand and two existing providers.' }] },
            finishReason: 'STOP',
            groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.org/source-1', title: 'Source one' } }, { web: { uri: 'https://example.org/source-2', title: 'Source two' } }] },
          }],
          usageMetadata,
        })
      }
      send(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(outputFor(stage, system, prompt)) }] }, finishReason: 'STOP' }], usageMetadata })
    })
  })
  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/v1beta`,
    calls,
    push: (...b: Behavior[]) => queue.push(...b),
    setDefault: (b: Behavior) => (defaultBehavior = b),
    setDelay: (ms: number) => (delayMs = ms),
    reset: () => {
      queue.length = 0
      calls.length = 0
      defaultBehavior = { kind: 'ok' }
      delayMs = opts.delayMs ?? 0
    },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()) }),
  }
}
