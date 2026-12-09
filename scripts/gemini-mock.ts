// Runs the Gemini mock as a standalone server (for local runs and load tests).
//   GEMINI_MOCK_PORT=8090 GEMINI_MOCK_DELAY_MS=1500 npx tsx scripts/gemini-mock.ts
import { startGeminiMock } from '../tests/helpers/geminiMock.js'

const m = await startGeminiMock({ port: Number(process.env.GEMINI_MOCK_PORT ?? 8090), delayMs: Number(process.env.GEMINI_MOCK_DELAY_MS ?? 0) })
console.log(`Gemini mock listening at ${m.url} (set GEMINI_BASE_URL to this)`)
