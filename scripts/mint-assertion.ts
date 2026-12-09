// Dev helper: mint a user assertion for manual testing (curl). Never use in production.
//   npx tsx scripts/mint-assertion.ts <userId> [privateKeyPath]
import { importPKCS8, SignJWT } from 'jose'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const sub = process.argv[2] ?? 'u_dev_user'
const keyPath = process.argv[3] ?? '.keys/assertion-private.pem'
const key = await importPKCS8(readFileSync(keyPath, 'utf8'), 'EdDSA')
const token = await new SignJWT({ email: `${sub}@example.com` })
  .setProtectedHeader({ alg: 'EdDSA' })
  .setSubject(sub)
  .setIssuer(process.env.AUTH_ASSERTION_ISSUER ?? 'humanfirst-web')
  .setAudience(process.env.AUTH_ASSERTION_AUDIENCE ?? 'human-first-backend')
  .setIssuedAt()
  .setJti(randomUUID())
  .setExpirationTime('60s')
  .sign(key)
process.stdout.write(token)
