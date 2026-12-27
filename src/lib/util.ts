import { createHash, randomUUID } from 'node:crypto'

/** Stable JSON (sorted keys) so equal inputs always hash the same. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
export const hashInput = (v: unknown) => sha256(stableStringify(v))
export const newId = () => randomUUID()

/** Normalise free text for hashing/comparison: trim, collapse whitespace. */
export const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

export const utcDay = (d = new Date()) => d.toISOString().slice(0, 10)
export const utcMonth = (d = new Date()) => d.toISOString().slice(0, 7)

/** Google counts daily search limits in Pacific time. */
export const pacificDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)

/** The network an address belongs to: one IPv6 customer owns a whole /64, so its addresses count as one. */
export function ipNetwork(ip: string) {
  const v4 = ip.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (v4) return v4[1]
  if (!ip.includes(':')) return ip
  const [head, tail] = ip.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':')
}

export function secondsUntilNextUtcDay(d = new Date()) {
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - d.getTime()) / 1000))
}
export function secondsUntilNextUtcMonth(d = new Date()) {
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
  return Math.max(1, Math.ceil((next - d.getTime()) / 1000))
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** Rough token estimate (≈4 chars/token) used only for quota reservation before the real count is known. */
export const estimateTokens = (chars: number) => Math.ceil(chars / 4)

/** Case-insensitive "is this quote really in the user's text" check. */
export function appearsIn(quote: string, haystack: string) {
  const q = norm(quote).toLowerCase().replace(/[“”"'`’]/g, '')
  if (q.length < 3) return false
  return norm(haystack).toLowerCase().replace(/[“”"'`’]/g, '').includes(q)
}
