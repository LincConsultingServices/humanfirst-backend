-- Human First Backend: initial schema.
-- Every user-owned table has user_id → user_profiles(id) ON DELETE CASCADE,
-- created_at/updated_at, and an index on (user_id, created_at DESC).
-- Stage outputs keep input_hash (sha256 of normalised input) so a completed stage
-- with the same input is returned from the database instead of calling Gemini again.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------- users
-- Identity is owned by the existing HumanFirst frontend auth. external_user_id is its
-- user id (e.g. "u_…"); rows are created on first verified request.
CREATE TABLE user_profiles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_user_id text NOT NULL UNIQUE CHECK (char_length(external_user_id) BETWEEN 1 AND 128),
  email            citext,
  display_name     text CHECK (char_length(display_name) <= 200),
  role             text NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  disabled_at      timestamptz,
  last_seen_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX user_profiles_email_idx ON user_profiles (email);
CREATE TRIGGER user_profiles_updated BEFORE UPDATE ON user_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- AI usage (referenced by stage rows)
CREATE TABLE ai_usage_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid REFERENCES user_profiles(id) ON DELETE SET NULL,
  request_id       text NOT NULL,
  route            text NOT NULL,
  stage            text NOT NULL,
  model            text NOT NULL,
  prompt_tokens    integer NOT NULL DEFAULT 0,
  output_tokens    integer NOT NULL DEFAULT 0,
  thinking_tokens  integer NOT NULL DEFAULT 0,
  total_tokens     integer NOT NULL DEFAULT 0,
  reserved_tokens  integer NOT NULL DEFAULT 0,
  latency_ms       integer NOT NULL,
  attempts         integer NOT NULL DEFAULT 1,
  outcome          text NOT NULL CHECK (outcome IN ('ok', 'timeout', 'rate_limited', 'upstream_error', 'invalid_output', 'blocked', 'aborted', 'auth_error', 'bad_request')),
  http_status      integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_usage_logs_user_created_idx ON ai_usage_logs (user_id, created_at DESC);
CREATE INDEX ai_usage_logs_created_idx ON ai_usage_logs (created_at DESC);
CREATE INDEX ai_usage_logs_outcome_idx ON ai_usage_logs (outcome, created_at DESC) WHERE outcome <> 'ok';

-- ---------------------------------------------------------------- Stage 1: Five U's
-- Field names follow the existing HumanFirst model:
-- love (Heart) · help (Hands) · learned (Head) · survived (Eyes) · walked (Feet).
CREATE TABLE five_us_responses (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  version          integer NOT NULL,
  love             text NOT NULL,
  help             text NOT NULL,
  learned          text NOT NULL,
  survived         text NOT NULL,
  walked           text NOT NULL,
  input_hash       text NOT NULL,
  analysis         jsonb,
  model            text,
  ai_usage_log_id  uuid REFERENCES ai_usage_logs(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, version),
  UNIQUE (user_id, input_hash)
);
CREATE INDEX five_us_user_created_idx ON five_us_responses (user_id, created_at DESC);
CREATE TRIGGER five_us_updated BEFORE UPDATE ON five_us_responses FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 2: unfair advantage
CREATE TABLE unfair_advantages (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  five_us_response_id uuid NOT NULL REFERENCES five_us_responses(id) ON DELETE CASCADE,
  follow_up_answers   jsonb NOT NULL DEFAULT '[]'::jsonb,
  statement           text NOT NULL,
  explanation         text NOT NULL,
  grounding           jsonb NOT NULL DEFAULT '[]'::jsonb,
  confirmed           boolean NOT NULL DEFAULT false,
  input_hash          text NOT NULL,
  model               text NOT NULL,
  prompt_version      text NOT NULL,
  ai_usage_log_id     uuid REFERENCES ai_usage_logs(id) ON DELETE SET NULL,
  superseded_at       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX unfair_adv_user_created_idx ON unfair_advantages (user_id, created_at DESC);
CREATE UNIQUE INDEX unfair_adv_user_hash_live_idx ON unfair_advantages (user_id, input_hash) WHERE superseded_at IS NULL;
CREATE TRIGGER unfair_adv_updated BEFORE UPDATE ON unfair_advantages FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 3: job discovery
-- source_type:
--   verified_listing   – returned by a job-listings API (e.g. Adzuna); has source_url + external_id
--   web_search_result  – a real URL from search grounding; NOT asserted to be an open vacancy
--   ai_suggested_role  – an AI-suggested job title; never has a company claim or a URL
CREATE TABLE job_opportunities (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  advantage_id     uuid NOT NULL REFERENCES unfair_advantages(id) ON DELETE CASCADE,
  discovery_hash   text NOT NULL,
  source_type      text NOT NULL CHECK (source_type IN ('verified_listing', 'web_search_result', 'ai_suggested_role')),
  source_name      text,
  source_url       text,
  external_id      text,
  title            text NOT NULL,
  company          text,
  location         text,
  description      text,
  why_fit          text,
  salary           jsonb,
  posted_at        timestamptz,
  fetched_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (source_type <> 'verified_listing' OR (source_url IS NOT NULL AND external_id IS NOT NULL AND source_name IS NOT NULL)),
  CHECK (source_type <> 'ai_suggested_role' OR (source_url IS NULL AND company IS NULL))
);
CREATE INDEX job_opps_user_created_idx ON job_opportunities (user_id, created_at DESC);
CREATE INDEX job_opps_user_discovery_idx ON job_opportunities (user_id, discovery_hash);
CREATE TRIGGER job_opps_updated BEFORE UPDATE ON job_opportunities FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 4: business discovery
CREATE TABLE business_opportunities (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  advantage_id     uuid NOT NULL REFERENCES unfair_advantages(id) ON DELETE CASCADE,
  discovery_hash   text NOT NULL,
  title            text NOT NULL,
  problem          text NOT NULL,
  solution         text NOT NULL,
  audience         text NOT NULL,
  risk             text NOT NULL CHECK (risk IN ('Low', 'Neutral', 'High')),
  why_fit          text,
  assumptions      jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [string]  (unverified)
  evidence         jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{claim, url, title}] (url from research sources only)
  model            text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX biz_opps_user_created_idx ON business_opportunities (user_id, created_at DESC);
CREATE INDEX biz_opps_user_discovery_idx ON business_opportunities (user_id, discovery_hash);
CREATE TRIGGER biz_opps_updated BEFORE UPDATE ON business_opportunities FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 5: selection
CREATE TABLE selected_opportunities (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  kind                     text NOT NULL CHECK (kind IN ('job', 'business')),
  job_opportunity_id       uuid REFERENCES job_opportunities(id) ON DELETE CASCADE,
  business_opportunity_id  uuid REFERENCES business_opportunities(id) ON DELETE CASCADE,
  rank                     smallint NOT NULL DEFAULT 1 CHECK (rank BETWEEN 1 AND 10),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'job' AND job_opportunity_id IS NOT NULL AND business_opportunity_id IS NULL)
      OR (kind = 'business' AND business_opportunity_id IS NOT NULL AND job_opportunity_id IS NULL))
);
CREATE INDEX selected_user_created_idx ON selected_opportunities (user_id, created_at DESC);
CREATE UNIQUE INDEX selected_user_job_idx ON selected_opportunities (user_id, job_opportunity_id) WHERE job_opportunity_id IS NOT NULL;
CREATE UNIQUE INDEX selected_user_biz_idx ON selected_opportunities (user_id, business_opportunity_id) WHERE business_opportunity_id IS NOT NULL;
CREATE TRIGGER selected_updated BEFORE UPDATE ON selected_opportunities FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 6: portfolio
CREATE TABLE portfolios (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  selected_opportunity_id  uuid NOT NULL REFERENCES selected_opportunities(id) ON DELETE CASCADE,
  variant                  text NOT NULL CHECK (variant IN ('job', 'business')),
  version                  integer NOT NULL,
  content                  jsonb NOT NULL,
  input_hash               text NOT NULL,
  model                    text NOT NULL,
  prompt_version           text NOT NULL,
  ai_usage_log_id          uuid REFERENCES ai_usage_logs(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (selected_opportunity_id, version)
);
CREATE INDEX portfolios_user_created_idx ON portfolios (user_id, created_at DESC);
CREATE INDEX portfolios_selection_hash_idx ON portfolios (selected_opportunity_id, input_hash);
CREATE TRIGGER portfolios_updated BEFORE UPDATE ON portfolios FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 7: validation
-- ai_assessment is ALWAYS model output. real_world_evidence is ONLY what the user records
-- (experiments run, conversations, sign-ups). The status never becomes real_world_validated
-- from AI output alone.
CREATE TABLE validation_results (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  selected_opportunity_id  uuid NOT NULL REFERENCES selected_opportunities(id) ON DELETE CASCADE,
  portfolio_id             uuid REFERENCES portfolios(id) ON DELETE SET NULL,
  ai_assessment            jsonb NOT NULL,
  sources                  jsonb NOT NULL DEFAULT '[]'::jsonb,
  real_world_evidence      jsonb NOT NULL DEFAULT '[]'::jsonb,
  status                   text NOT NULL DEFAULT 'ai_assessed' CHECK (status IN ('ai_assessed', 'real_world_in_progress', 'real_world_validated', 'real_world_invalidated')),
  input_hash               text NOT NULL,
  model                    text NOT NULL,
  prompt_version           text NOT NULL,
  ai_usage_log_id          uuid REFERENCES ai_usage_logs(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX validation_user_created_idx ON validation_results (user_id, created_at DESC);
CREATE INDEX validation_selection_hash_idx ON validation_results (selected_opportunity_id, input_hash);
CREATE TRIGGER validation_updated BEFORE UPDATE ON validation_results FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- Stage 8: final report
CREATE TABLE generated_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  version          integer NOT NULL,
  content          jsonb NOT NULL,
  source_ids       jsonb NOT NULL,
  input_hash       text NOT NULL,
  model            text,
  ai_usage_log_id  uuid REFERENCES ai_usage_logs(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, version)
);
CREATE INDEX reports_user_created_idx ON generated_reports (user_id, created_at DESC, id DESC);
CREATE INDEX reports_user_hash_idx ON generated_reports (user_id, input_hash);
CREATE TRIGGER reports_updated BEFORE UPDATE ON generated_reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------- usage roll-up + audit
CREATE TABLE usage_daily (
  user_id          uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  day              date NOT NULL,
  requests         integer NOT NULL DEFAULT 0,
  tokens           bigint NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, day)
);
CREATE TRIGGER usage_daily_updated BEFORE UPDATE ON usage_daily FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE audit_logs (
  id               bigserial PRIMARY KEY,
  actor_user_id    uuid REFERENCES user_profiles(id) ON DELETE SET NULL,
  actor_type       text NOT NULL DEFAULT 'user' CHECK (actor_type IN ('user', 'admin_token', 'system')),
  action           text NOT NULL,
  target_type      text,
  target_id        text,
  request_id       text,
  ip_hash          text,
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_actor_created_idx ON audit_logs (actor_user_id, created_at DESC);
CREATE INDEX audit_logs_action_created_idx ON audit_logs (action, created_at DESC);
