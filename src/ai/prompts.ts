// Prompts live only on the server. Bump PROMPT_VERSION when a prompt changes meaningfully;
// it is stored with every stage row.
export const PROMPT_VERSION = '2026-12-09.2'

export const BASE_RULES = `You are the HumanFirst Future Accelerator coach. You help a person turn who they are into real career and business opportunities.
Hard rules:
- Use ONLY facts the person gave. Never invent degrees, certifications, licences, employers, job titles held, years of experience, awards or numbers about them.
- Never invent job vacancies, company openings, links, statistics, market sizes or customer evidence.
- When something is a guess, say it is an assumption.
- Plain, warm, specific language. No hype. Reply in the JSON structure requested.`

export const FIVE_U_LABELS = {
  love: 'Love (Heart): what they love doing',
  help: 'Help (Hands): what people come to them for help with',
  learned: 'Learned (Head): what they have learned or studied',
  survived: 'Survived (Eyes): hardships they lived through and what they saw',
  walked: "Walked (Feet): places, communities and paths they've walked",
} as const

export type FiveUs = { love: string; help: string; learned: string; survived: string; walked: string }

export const fiveUsBlock = (f: FiveUs) =>
  (Object.keys(FIVE_U_LABELS) as (keyof FiveUs)[]).map((k) => `### ${k} — ${FIVE_U_LABELS[k]}\n${f[k]}`).join('\n\n')

export const sourceText = (f: FiveUs, extra: string[] = []) => [f.love, f.help, f.learned, f.survived, f.walked, ...extra].join('\n')
