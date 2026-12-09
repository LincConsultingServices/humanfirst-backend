# Deployment (Google Cloud Run + Cloud SQL + Redis)

The HumanFirst frontend already deploys to Cloud Run (`humanfirst-web`, `us-central1`), so the backend uses the same project and region.

> **Status:** not deployed yet. Deploying needs a GCP project with billing, `gcloud` installed and logged in, and permission to create Cloud SQL, Memorystore or Upstash, Secret Manager secrets, and Cloud Run services. None of this was available from the build machine.

## 1. One-time setup

```bash
gcloud auth login
gcloud config set project YOUR_PROJECT_ID
REGION=us-central1

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com \
  sqladmin.googleapis.com secretmanager.googleapis.com vpcaccess.googleapis.com redis.googleapis.com

gcloud artifacts repositories create backend --repository-format=docker --location=$REGION
```

### PostgreSQL (Cloud SQL)
```bash
gcloud sql instances create hfb-pg --database-version=POSTGRES_17 --region=$REGION \
  --tier=db-custom-1-3840 --availability-type=zonal --network=default --no-assign-ip
gcloud sql databases create hfb --instance=hfb-pg
gcloud sql users create hfb_app --instance=hfb-pg --password="$(openssl rand -base64 24)"   # store it, then:
printf 'postgres://hfb_app:PASSWORD@PRIVATE_IP:5432/hfb' | gcloud secrets create hfb-database-url --data-file=-
```
Using a private IP plus a VPC connector keeps the database off the internet. Size `max_connections` to at least `max-instances × DB_POOL_MAX + 10`.

### Redis
Pick one:
* **Memorystore** (private, same VPC):
  `gcloud redis instances create hfb-redis --size=1 --region=$REGION --redis-version=redis_7_2`. Then store `redis://IP:6379` in the secret `hfb-redis-url`.
* **Upstash** (serverless, TLS): create a database and store its `rediss://…` URL in the secret `hfb-redis-url`. No VPC connector is needed for Redis in this case.

### VPC connector (for private Cloud SQL / Memorystore)
```bash
gcloud compute networks vpc-access connectors create hfb-connector --region=$REGION --range=10.8.0.0/28
```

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
Give the Cloud Run runtime service account `roles/secretmanager.secretAccessor` on these secrets. Give the Cloud Build account `roles/run.admin` and `roles/iam.serviceAccountUser`. Delete the local `.keys/` folder after uploading.

## 2. Build, migrate, deploy

```bash
gcloud builds submit --config cloudbuild.yaml \
  --substitutions=_REGION=us-central1,_SERVICE=human-first-backend,_VPC_CONNECTOR=hfb-connector
```
This builds the image, runs `dist/src/db/migrate.js` as a Cloud Run job (idempotent, with an advisory lock), then deploys the service with the secrets attached.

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
