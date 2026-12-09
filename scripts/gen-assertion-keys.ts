// Generates the Ed25519 key pair for frontend → backend user assertions.
//   PRIVATE key → frontend only (BACKEND_ASSERTION_PRIVATE_KEY, in Secret Manager)
//   PUBLIC key  → backend (AUTH_ASSERTION_PUBLIC_KEY)
// Writes to files instead of printing so the private key does not end up in terminal history/logs.
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const dir = path.resolve(process.argv[2] ?? '.keys')
if (existsSync(path.join(dir, 'assertion-private.pem'))) {
  console.error(`${dir}/assertion-private.pem already exists; refusing to overwrite.`)
  process.exit(1)
}
mkdirSync(dir, { recursive: true })
const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true })
writeFileSync(path.join(dir, 'assertion-private.pem'), await exportPKCS8(privateKey), { mode: 0o600 })
writeFileSync(path.join(dir, 'assertion-public.pem'), await exportSPKI(publicKey))
console.log(`Wrote ${dir}/assertion-private.pem (frontend secret) and ${dir}/assertion-public.pem (backend). .keys/ is gitignored.`)
