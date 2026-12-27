# Deployment (Google Cloud Run + Cloud SQL + Redis)

Everything runs in `us-central1` (Iowa), next to the frontend, in the project `humanfirst-backend-3e625`.

## 1. One-time setup

```bash
gcloud auth login
gcloud config set project humanfirst-backend-3e625
REGION=us-central1
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  sqladmin.googleapis.com secretmanager.googleapis.com compute.googleapis.com redis.googleapis.com iam.googleapis.com
gcloud artifacts repositories create backend --repository-format=docker --location=$REGION
```

Two service accounts, each with only what it needs:
* `hfb-runtime` (the running backend): `roles/cloudsql.client`, and `roles/secretmanager.secretAccessor` on each of its six secrets. It cannot read the frontend's private signing key.
* `hfb-build` (Cloud Build): `roles/artifactregistry.writer`, `roles/run.admin`, `roles/logging.logWriter`, `roles/storage.objectViewer`, and `roles/iam.serviceAccountUser` on `hfb-runtime`.

### PostgreSQL (Cloud SQL)
```bash
gcloud sql instances create hfb-pg --database-version=POSTGRES_17 --edition=enterprise --tier=db-g1-small --region=$REGION \
  --storage-size=10 --storage-auto-increase --backup --enable-point-in-time-recovery \
  --connector-enforcement=REQUIRED --ssl-mode=ENCRYPTED_ONLY --deletion-protection
gcloud sql databases create hfb --instance=hfb-pg
```
Create the user `hfb_app` with a random password. Its address, stored in the secret `hfb-database-url`, uses Google's secure connector (the server refuses direct connections): `postgres://hfb_app:PASSWORD@/hfb?host=/cloudsql/PROJECT:REGION:hfb-pg`.

`db-g1-small` allows about 50 connections, so keep `_MAX_INSTANCES × _DB_POOL_MAX` below that. For heavy traffic, move to a dedicated size such as `db-custom-1-3840`.

### Redis (Memorystore)
```bash
gcloud redis instances create hfb-redis --size=1 --tier=basic --region=$REGION --redis-version=redis_7_2 \
  --network=default --enable-auth --redis-config=maxmemory-policy=noeviction
```
Store `redis://:AUTH_STRING@IP:6379` in the secret `hfb-redis-url`. Redis only has a private address; Cloud Run reaches it with Direct VPC egress.

### Secrets
```bash
npm run assertion:keys                      # writes .keys/assertion-{private,public}.pem (gitignored)
gcloud secrets create hfb-assertion-public-key --data-file=.keys/assertion-public.pem
gcloud secrets create hfb-assertion-private-key --data-file=.keys/assertion-private.pem   # for the FRONTEND service only
printf '%s' "$GEMINI_API_KEY" | gcloud secrets create hfb-gemini-api-key --data-file=-
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create hfb-admin-token --data-file=-
openssl rand -hex 24 | tr -d '\n' | gcloud secrets create hfb-metrics-token --data-file=-
# optional verified jobs
printf '%s' "$ADZUNA_APP_KEY" | gcloud secrets create hfb-adzuna-app-key --data-file=-
```
Delete the local `.keys/` folder after uploading.

## 2. Build, migrate, deploy

```bash
gcloud builds submit --config cloudbuild.yaml --substitutions=_TAG=v1               # staging revision, no live traffic
gcloud builds submit --config cloudbuild.yaml --substitutions=_TAG=v1,_MIGRATE=yes  # also apply new migrations first
```
The new revision only answers on its own `staging` address. After testing it, switch the traffic:
```bash
gcloud run services update-traffic human-first-backend --region us-central1 --to-tags staging=100
```
### The separate staging backend
`human-first-backend-staging` serves the staging website. It has its own database (`hfb_staging`, on the same server), its own login (`hfb_staging_app`, with no rights in the live database), its own Redis database (number 1) and its own service account (`hfb-staging-runtime`). It sleeps when nobody uses it. Always pass all of these together:
```bash
gcloud builds submit --config cloudbuild.yaml --substitutions=_TAG=v1,_MIGRATE=yes,_SERVICE=human-first-backend-staging,_RUNTIME_SA=hfb-staging-runtime,_DATABASE_SECRET=hfb-staging-database-url,_REDIS_SECRET=hfb-staging-redis-url,_MIN_INSTANCES=0,_MAX_INSTANCES=2,_DB_POOL_MAX=2
gcloud run services update-traffic human-first-backend-staging --region us-central1 --to-latest   # after each later deployment
```
Live allows up to 40 database connections and staging 4, out of about 50.

Migrations run `dist/src/db/migrate.js` as a Cloud Run job (each file once, with an advisory lock). They never run unless `_MIGRATE=yes`.

To add the optional Adzuna integration:
```bash
gcloud run services update human-first-backend --region us-central1 \
  --update-env-vars ADZUNA_APP_ID=YOUR_ID,ADZUNA_COUNTRY=us --update-secrets ADZUNA_APP_KEY=hfb-adzuna-app-key:latest
```

### Recommended: keep the API private
Only the frontend server needs to call the API:
* deploy with `--no-allow-unauthenticated`, and give the **frontend's** service account `roles/run.invoker`; or
* use `--ingress=internal` with the frontend on the same VPC.

With either option, the API is not reachable from the internet at all. The assertion check still applies to every request.

## 3. Environment variables

See [`.env.example`](../.env.example). These are required in production: `DATABASE_URL`, `REDIS_URL`, `AUTH_ASSERTION_PUBLIC_KEY`, `CORS_ORIGINS`, and `GEMINI_API_KEY` (without it, AI routes return 503 `AI_NOT_CONFIGURED`).

## 4. Monitoring and alerts

* **Logs:** JSON (pino) to Cloud Logging. Each line has a `reqId`. Filter with `jsonPayload.reqId="…"`.
* **Uptime check:** `GET /api/v1/health?deep=1` every minute. Alert if it fails twice in a row.
* **Metrics:** either scrape `/metrics` with Managed Prometheus (sidecar or a Cloud Run job, using `Bearer METRICS_TOKEN`), or create log-based metrics. Suggested alert policies:

| Alert | Condition |
|---|---|
| API errors | 5xx rate > 2% for 5 min (`hfb_http_request_duration_seconds_count{status=~"5.."}`) |
| AI failures | `hfb_ai_calls_total{outcome!="ok"}` / all > 10% for 10 min |
| Provider throttling | `rate(hfb_ai_provider_rate_limited_total[5m]) > 0.5` for 10 min |
| Token spend | `increase(hfb_ai_tokens_total[1h])` above your hourly budget |
| DB / Redis down | `hfb_db_up == 0` or `hfb_redis_up == 0` (from the deep health check) |
| Latency | p95 of `hfb_http_request_duration_seconds` for non-AI routes > 1 s |

* **Spend:** set a Google Cloud budget alert on the Gemini API (Generative Language API) SKU. The in-app token budgets are per user. The kill switch (`POST /api/v1/admin/ai-kill-switch`) stops all AI spend immediately.

## 5. Rollback

`gcloud run services update-traffic human-first-backend --to-revisions=PREVIOUS=100 --region us-central1`. Migrations only add things (no destructive changes so far), so older revisions keep working.

## Local development

```bash
npm ci
npm run dev:postgres            # embedded Postgres on :55432 (no Docker needed); leave running
cp .env.example .env            # set DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/hfb, REDIS_URL=memory://
npm run assertion:keys          # put .keys/assertion-public.pem into AUTH_ASSERTION_PUBLIC_KEY
npm run migrate
npm run gemini:mock             # optional: fake Gemini on :8090 → GEMINI_BASE_URL=http://127.0.0.1:8090/v1beta
npm run dev
```
