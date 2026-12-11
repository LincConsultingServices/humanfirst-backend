// Meaningless input (keyboard mashing, placeholders) must never be turned into confident output.
// Two layers:
//  1. obviousGibberish(): a cheap, conservative check run before any AI call (no tokens spent);
//  2. the model's own `inputCheck` verdict, returned with every stage that reads the person's words.
// Either way the stage stops with UNCLEAR_INPUT (422) and a message naming what to fix; nothing is saved.
import { z } from 'zod'
import { AppError } from '../lib/errors.js'

export const InputCheck = z.object({
  clear: z.boolean(),
  unclear: z.array(z.object({ field: z.string().max(60), reason: z.string().max(300) })).max(12),
})
export type InputCheckT = z.infer<typeof InputCheck>

/** Prompt rules for the `inputCheck` field. `fields` names what the model may list. */
export const inputCheckRules = (fields: string[]) => `
inputCheck (decide this FIRST):
- Mark a field unclear ONLY if it is random letters or keyboard mashing (e.g. "asdfgh", "edfgb", "sdfwerwe", "2w3ertg"), placeholder text ("test", "xxx", "abc", "123", "lorem ipsum"), or has no understandable meaning at all.
- Short, simple, misspelled, informal, slang or non-English answers ARE clear. When in doubt, it is clear.
- Use these field names exactly: ${fields.join(', ')}. reason: one short, kind sentence saying what you could not understand.
- If any field is unclear: set clear=false, list every unclear field, and fill the rest of the output with minimal placeholder text. It will be discarded and NEVER shown, so do not build anything on the unclear text.`

const VOWELS = /[aeiouyàáâãäåæèéêëìíîïòóôõöøùúûüýÿăâêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/i
// Neighbouring-key runs that do not occur inside real words (checked against common English words such as
// "property", "answer", "afghan", which contain other runs and must not be flagged).
const KEYBOARD_RUNS = ['qwe', 'sdf', 'dfg', 'ghj', 'hjk', 'jkl', 'zxc', 'xcv', 'cvb', 'vbn', 'bnm', 'qwer', 'asdf', 'zxcv']

/** One token that cannot be a word in any language we expect: letters mixed with digits, no vowel, or a keyboard run. */
function junkToken(t: string) {
  const w = t.toLowerCase()
  if (!/\p{L}/u.test(w)) return true // no letters at all, e.g. "123", "###"
  if (/\d/.test(w) && /\p{L}/u.test(w) && !/^\d+(st|nd|rd|th|s|k|m|yrs?|am|pm)$/.test(w)) return true // "2w3ertg", "23ty" (but not "1990s", "5k")
  if (/^\p{L}{3,}$/u.test(w) && !VOWELS.test(w) && /^[a-z]+$/.test(w)) return true // "dfgb", "sdfgh" (Latin letters only)
  return KEYBOARD_RUNS.some((r) => w.includes(r))
}

/**
 * True only when EVERY word of the text is junk, so real answers with a typo or two always pass.
 * Non-Latin scripts are never flagged here; the model's check covers them.
 */
export function obviousGibberish(text: string) {
  const tokens = text.split(/[\s,.;:!?/()"'\-–—]+/).filter((t) => t.length >= 3)
  if (!tokens.length) return /^[^\p{L}]*$/u.test(text.trim()) // only symbols/digits, e.g. "...", "123"
  return tokens.every(junkToken)
}

export type FieldLabels = Record<string, string>

/** Throws UNCLEAR_INPUT listing each unclear field with its label, in the order the labels are given. */
export function rejectUnclear(unclear: { field: string; reason?: string }[], labels: FieldLabels, ask: string): never {
  const known = Object.keys(labels).filter((k) => unclear.some((u) => u.field === k))
  const fields = (known.length ? known : unclear.map((u) => u.field)).map((f) => ({ field: f, label: labels[f] ?? f, reason: unclear.find((u) => u.field === f)?.reason || 'We could not understand this.' }))
  const names = fields.map((f) => f.label)
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  throw new AppError('UNCLEAR_INPUT', `We couldn't understand your ${list}. ${ask}`, { details: { fields } })
}

/** The named texts that are obvious gibberish (blank ones are skipped). */
export function flagged(texts: Record<string, string | undefined>) {
  return Object.entries(texts)
    .filter(([, v]) => v && v.trim() && obviousGibberish(v))
    .map(([field]) => ({ field, reason: 'This looks like random letters rather than words.' }))
}

/** Runs the cheap pre-check over named texts and throws before any AI call if one is obvious gibberish. */
export function precheck(texts: Record<string, string | undefined>, labels: FieldLabels, ask: string) {
  const bad = flagged(texts)
  if (bad.length) rejectUnclear(bad, labels, ask)
}

/**
 * For stages where the model checks too: throws before any AI call only when EVERY filled-in field is
 * obvious gibberish. Otherwise returns the flagged fields, to be reported together with the model's verdict
 * so the person sees every problem at once.
 */
export function precheckAll(texts: Record<string, string | undefined>, labels: FieldLabels, ask: string) {
  const bad = flagged(texts)
  const filled = Object.values(texts).filter((v) => v && v.trim()).length
  if (bad.length && bad.length === filled) rejectUnclear(bad, labels, ask)
  return bad
}

/** After the model answers: stop if it, or the pre-check, found any input unclear. */
export function enforce(check: InputCheckT, labels: FieldLabels, ask: string, pre: { field: string; reason?: string }[] = []) {
  const unclear = [...pre, ...check.unclear.filter((u) => !pre.some((p) => p.field === u.field))]
  if (!check.clear && !unclear.length) unclear.push({ field: Object.keys(labels)[0] })
  if (unclear.length) rejectUnclear(unclear, labels, ask)
}
