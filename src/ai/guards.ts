// Deterministic checks applied to AI output before anything is stored.
import { appearsIn, norm } from '../lib/util.js'

// Qualification / credential claims the model must never invent.
const CREDENTIAL = /\b(ph\.?\s?d|doctorate|doctoral|master'?s(?: degree)?|bachelor'?s(?: degree)?|mba|m\.?sc|b\.?sc|b\.?a\.|m\.?a\.|degree|diploma|certified|certification|certificate|licensed|licence|license|accredited|chartered|cpa|pmp|cfa|board[- ]certified|registered nurse|\d+\+?\s*(?:years?|yrs?))\b/gi

const canon = (s: string) => s.toLowerCase().replace(/[^a-z0-9+]/g, '')

/**
 * Returns a problem string if `output` mentions a qualification that does not appear in the
 * user's own words (`source`). Used as a repair trigger: the model gets one chance to fix it.
 */
export function inventedQualifications(output: string, source: string): string | null {
  const src = norm(source).toLowerCase()
  const srcCanon = canon(src)
  const bad = new Set<string>()
  for (const m of output.matchAll(CREDENTIAL)) {
    const term = m[0]
    if (src.includes(term.toLowerCase())) continue
    if (srcCanon.includes(canon(term))) continue
    bad.add(term)
  }
  if (!bad.size) return null
  return `it mentions qualifications the user never stated (${[...bad].slice(0, 5).join(', ')}). Remove them; describe only what the user actually said`
}

export const hasUrl = (s: string) => /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\./i.test(s)

/** Keep only quotes that really appear in the user's text. */
export function keepRealQuotes<T extends { quote: string }>(items: T[], source: string): T[] {
  return items.filter((i) => appearsIn(i.quote, source))
}

/**
 * Evidence must cite a URL that came back from search grounding. Anything else is not evidence:
 * it is moved to assumptions.
 */
export function splitEvidence(
  evidence: { claim: string; sourceUrl: string }[],
  assumptions: string[],
  sources: { title: string; url: string }[],
) {
  const byUrl = new Map(sources.map((s) => [s.url, s]))
  const kept: { claim: string; url: string; title: string }[] = []
  const moved: string[] = []
  for (const e of evidence) {
    const s = byUrl.get(e.sourceUrl.trim())
    if (s) kept.push({ claim: e.claim, url: s.url, title: s.title })
    else moved.push(e.claim)
  }
  return { evidence: kept, assumptions: [...assumptions, ...moved] }
}

/**
 * The AI cites sources by their number in the list ([3]); the server puts the real link in. Search links are
 * very long, so having the AI copy them is slow and one wrong character loses the source.
 */
export function sourceUrlFor(cited: string, sources: { url: string }[]): string {
  const n = cited.trim().match(/^\[?\s*(\d{1,2})\s*\]?$/)
  return n ? (sources[Number(n[1]) - 1]?.url ?? '') : cited.trim()
}

/** Replaces every [n] or [n, m] in a text with the link of that source; numbers that are not on the list are removed. */
export function expandCitations(text: string, sources: { url: string }[]): string {
  return text.replace(/\s*\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g, (_, list: string) =>
    list.split(',').map((n) => sources[Number(n) - 1]?.url).filter(Boolean).map((u) => ` [${u}]`).join(''),
  )
}
