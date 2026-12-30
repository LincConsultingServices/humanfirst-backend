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

export type MockCall = { model: string; stage: string; apiKeyPresent: boolean; at: number; schema: string; prompt: string }

const U = ['love', 'help', 'learned', 'survived', 'walked'] as const

function sections(prompt: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of prompt.matchAll(/### (\w+) — [^\n]*\n([^#]+)/g)) out[m[1]] = m[2].trim()
  return out
}
const firstWords = (s: string, n = 3) => s.split(/\s+/).slice(0, n).join(' ')
const sourcesIn = (prompt: string) => [...prompt.matchAll(/\[\d+\] (https:\/\/\S+)/g)].map((m) => m[1])

/** Text containing this marker passes the quick pre-check but the (mock) model judges it unclear. */
export const MODEL_UNCLEAR = 'blorptune'
const unclearIn = (pairs: [string, string | undefined][]) => {
  const unclear = pairs.filter(([, v]) => v?.includes(MODEL_UNCLEAR)).map(([field]) => ({ field, reason: 'Not understandable.' }))
  return { clear: unclear.length === 0, unclear }
}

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
        inputCheck: unclearIn(U.map((u) => [u, sec[u]])),
      }
    case 'unfair_advantage': {
      const words = prompt.match(/### love — [^\n]*\n([^\n]+)/)?.[1] ?? ''
      const help = prompt.match(/### help — [^\n]*\n([^\n]+)/)?.[1] ?? ''
      const survived = prompt.match(/### survived — [^\n]*\n([^\n]+)/)?.[1] ?? ''
      return {
        statement: prompt.includes('MOCK_GENERIC')
          ? 'My unfair advantage is combining what I love with how I help people.'
          : 'My unfair advantage is that I have learned to help kids read words they are stuck on, and be patient when English is new.',
        explanation: 'You turn learning English from scratch into patient help for kids who are stuck on a word.',
        grounding: [
          { claim: 'Loves this work', source: 'love', quote: firstWords(words) },
          { claim: 'People ask for help', source: 'help', quote: firstWords(help) },
          ...(survived ? [{ claim: 'What they came through', source: 'survived' as const, quote: firstWords(survived) }] : []),
        ],
        inputCheck: unclearIn([...prompt.matchAll(/^(answer_\d+): (.*)$/gm)].map((m) => [m[1], m[2]])),
      }
    }
    case 'job_roles':
      return {
        roles: [
          { title: 'Community Program Coordinator', emerging: false, whyFit: 'You help people and organise them.', searchQuery: 'program coordinator', risk: 'Low', keywords: ['program coordination', 'community outreach'], firstStep: 'Plan one free reading hour at the library and write up how it went.', employerTypes: ['community nonprofits', 'public libraries'] },
          { title: 'Customer Success Associate', emerging: false, whyFit: 'People come to you for help.', searchQuery: 'customer success', risk: 'Neutral', keywords: ['customer support'], firstStep: 'Write a one-page guide that answers the questions neighbours ask you most.', employerTypes: ['community nonprofits', 'public libraries'] },
          { title: 'Peer Mentor', emerging: true, whyFit: 'Your story helps others.', searchQuery: 'peer mentor', risk: 'Low', keywords: [], firstStep: 'Write down your own story as a short talk you could give to new arrivals.', employerTypes: ['community nonprofits', 'public libraries'] },
          { title: 'Role 4', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 4', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
          { title: 'Role 5', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 5', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
          { title: 'Role 6', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 6', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
          { title: 'Role 7', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 7', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
          { title: 'Role 8', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 8', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
          { title: 'Role 9', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 9', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
          { title: 'Role 10', emerging: false, whyFit: 'You help neighbours with everyday problems.', searchQuery: 'role 10', risk: 'Neutral', keywords: [], firstStep: 'Help one neighbour this week and write down what you did.', employerTypes: ['local charities', 'city services'] },
        ],
      }
    case 'business_ideas':
      return {
        opportunities: [
          {
            title: 'Neighbourhood tutoring circle', problem: 'Parents nearby cannot find affordable help.', solution: 'Small group sessions run from a library.', audience: 'Local parents', risk: 'Low',
            whyFit: 'You love teaching.', assumptions: ['Parents will pay a small fee'], keywords: ['tutoring', 'homework help', 'reading'], firstStep: 'Ask 5 parents at the library if they would try a free group session.',
            evidence: [...(prompt.includes('\n[1] ') ? [{ claim: 'Local tutors charge $30 per hour', source: '1' }] : []), { claim: 'Made-up statistic', source: '99' }],
          },
          { title: 'Resume clinic', problem: 'Job seekers struggle with resumes.', solution: 'Weekly drop-in clinic.', audience: 'Job seekers', risk: 'Neutral', whyFit: 'People ask you for help.', assumptions: [], evidence: [], keywords: ['local help', 'small business', 'community'], firstStep: 'Offer a free first session to 3 people this Saturday.' },
          { title: 'Form-filling help desk', problem: 'Newcomers get stuck on official forms.', solution: 'Saturday help desk at the library.', audience: 'New arrivals', risk: 'Low', whyFit: 'Neighbours ask you to fill forms.', assumptions: [], evidence: [], keywords: ['local help', 'small business', 'community'], firstStep: 'Offer a free first session to 3 people this Saturday.' },
          { title: 'Family shop bookkeeping', problem: 'Small family shops lose track of money.', solution: 'Monthly bookkeeping visits.', audience: 'Family-run shops', risk: 'Neutral', whyFit: 'You taught yourself bookkeeping for your family shop.', assumptions: [], evidence: [], keywords: ['local help', 'small business', 'community'], firstStep: 'Offer a free first session to 3 people this Saturday.' },
          { title: 'English for new arrivals', problem: 'Teenagers who just moved struggle with English at school.', solution: 'After-school English and reading group.', audience: 'Newly arrived teens', risk: 'Low', whyFit: 'You learned English from scratch at fifteen.', assumptions: [], evidence: [], keywords: ['local help', 'small business', 'community'], firstStep: 'Offer a free first session to 3 people this Saturday.' },
          ...Array.from({ length: Number(system.match(/EXACTLY (\d+)/)?.[1] ?? 5) - 5 }, (_, i) => ({ title: `Extra idea ${i + 1}`, problem: 'Newcomers need help with everyday tasks.', solution: 'I sit with them once a week.', audience: 'New arrivals', risk: 'Low', whyFit: 'U WALKED: You know this life.', assumptions: [], evidence: [], keywords: ['local help', 'small business', 'community'], firstStep: 'Offer a free first session to 3 people this Saturday.' })),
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
    case 'validator_advisor':
      return {
        reply: 'Who exactly pays for this, and what do they use today instead? Talk to five of them this week before you spend money.',
        inputCheck: system.includes('Check the idea title') ? unclearIn([['description', prompt]]) : { clear: true, unclear: [] },
      }
    case 'validator_report': {
      const keys = [...(system + prompt).matchAll(/(\w+)=[^;(]+\((\d+)\)/g)].map((m) => ({ key: m[1], weight: Number(m[2]) }))
      return {
        summary: 'A small local service with some signs of demand that still needs real customers to confirm it.',
        problem: 'Parents cannot find affordable after-school reading help.', idealCustomer: 'Working parents of 6-10 year olds nearby.',
        demand: 'Some local discussion found; not yet proven.', marketSize: { tam: 'Not enough reliable data', sam: 'Not enough reliable data', som: 'Not enough reliable data', assumptions: 'Estimate from local school enrolment.' },
        competitors: [{ name: 'Source one', type: 'Direct', notes: 'Named in research.', verified: true }, { name: 'Imaginary Tutors Inc', type: 'Direct', notes: 'Not in research.', verified: true }],
        marketGaps: ['Low-cost small groups'], valueProposition: 'Trusted, affordable reading help close to home.', businessModel: 'Monthly subscription', revenue: 'Fees per child', costs: 'Room hire and materials',
        failureRisks: [{ risk: 'Too few paying parents', why: 'Price sensitivity', severity: 'High', evidence: 'Not yet validated', mitigation: 'Run a paid pilot' }],
        successStrategies: ['Partner with the library'], pivots: ['Offer online sessions'],
        scorecard: keys.map((k) => ({ key: k.key, label: k.key, score: Math.ceil(k.weight / 2), reason: 'Based on the conversation.', evidence: 'Not yet validated', missing: 'Customer interviews', improvement: 'Talk to parents' })),
        recommendationReason: 'Worth a cheap test before investing.',
        verifiedFacts: [...(prompt.includes('\n[1] ') ? ['Local demand was discussed online [1]', 'A fact with a number that is not on the list [99]'] : []), 'Half of parents want tutoring [https://made-up.example/stat]'],
        assumptions: ['Parents will pay monthly'], missingInfo: ['Price parents accept'], mvp: 'One free trial session', requirements: ['A room', 'Reading books'],
        sevenDayPlan: ['Day 1', 'Day 2', 'Day 3', 'Day 4', 'Day 5', 'Day 6', 'Day 7'], thirtyDayPlan: ['Week 1', 'Week 2', 'Week 3', 'Week 4'],
        interviewQuestions: ['How do you handle reading help today?'],
        experiments: [{ experiment: 'Parent interviews', hypothesis: 'Parents struggle to find help', audience: 'Local parents', action: 'Interview 10 parents', expectedEvidence: '6 of 10 say yes' }],
        nextSteps: ['Book 5 interviews'],
      }
    }
    case 'improve_combine':
    case 'improve_zero_budget':
      return { title: 'Weekend reading club for kids', oneLiner: 'A small reading club run from home.', problem: 'Kids fall behind in reading.', solution: 'I run a free weekend reading club because I teach reading.', audience: 'Parents nearby', keywords: ['reading', 'tutoring'], firstStep: 'Ask 5 parents this week.', risk: 'Low' }
    case 'improve_skeptic':
      return { criticisms: [1, 2, 3].map((n) => ({ challenge: `Criticism ${n}`, response: `Answer ${n}` })) }
    case 'plan_options':
      return { options: [1, 2, 3].map((n) => ({ problem: `Problem ${n}`, solution: `I would fix problem ${n} by teaching reading.` })) }
    case 'business_plan':
      return {
        headline: 'Day-one reading support plan', problem: 'Students fall behind. Teachers lack time.', solution: 'I set up small reading groups.',
        whyMe: 'I teach reading. I learned English from scratch.', days30: 'Meet the team.', days60: 'Run two groups.', days90: 'Share what worked.',
        measures: ['Attendance', 'Reading level checks', 'Teacher feedback'], resumeTitle: 'Reading support plan', resumeBullets: ['Designed a plan', 'Planned groups', 'Outlined measures'],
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
      calls.push({ model, stage, apiKeyPresent: !!req.headers['x-goog-api-key'], at: Date.now(), schema: JSON.stringify((body as { generationConfig?: { responseJsonSchema?: unknown } }).generationConfig?.responseJsonSchema ?? null), prompt })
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
            groundingMetadata: { webSearchQueries: ['one', 'two', 'three'], groundingChunks: [{ web: { uri: 'https://example.org/source-1', title: 'Source one' } }, { web: { uri: 'https://example.org/source-2', title: 'Source two' } }] },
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
