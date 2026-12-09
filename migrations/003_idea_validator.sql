-- Business Idea Validator: an advisor conversation per idea, versioned AI reports, and the
-- founder's real-world experiment results kept apart from the AI's assessment.

CREATE TABLE idea_validations (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  business_opportunity_id  uuid REFERENCES business_opportunities(id) ON DELETE SET NULL,
  title                    text NOT NULL CHECK (char_length(title) BETWEEN 3 AND 140),
  description              text NOT NULL CHECK (char_length(description) BETWEEN 10 AND 2000),
  url                      text CHECK (url IS NULL OR char_length(url) <= 300),
  location                 text CHECK (location IS NULL OR char_length(location) <= 200),
  messages                 jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idea_validations_user_idx ON idea_validations (user_id, updated_at DESC);
CREATE TRIGGER idea_validations_updated BEFORE UPDATE ON idea_validations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One row per generated report version. `report` is the AI assessment only.
CREATE TABLE idea_validation_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  validation_id    uuid NOT NULL REFERENCES idea_validations(id) ON DELETE CASCADE,
  version          integer NOT NULL CHECK (version > 0),
  title            text NOT NULL,
  description      text NOT NULL,
  report           jsonb NOT NULL,
  sources          jsonb NOT NULL DEFAULT '[]'::jsonb,
  model            text NOT NULL,
  prompt_version   text NOT NULL,
  ai_usage_log_id  uuid REFERENCES ai_usage_logs(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (validation_id, version)
);
CREATE INDEX idea_validation_reports_user_idx ON idea_validation_reports (user_id, created_at DESC);

-- What actually happened when the founder ran an experiment. Written only by the founder.
CREATE TABLE idea_experiment_results (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES user_profiles(id) ON DELETE CASCADE,
  validation_id   uuid NOT NULL REFERENCES idea_validations(id) ON DELETE CASCADE,
  experiment_id   text NOT NULL CHECK (char_length(experiment_id) BETWEEN 1 AND 20),
  actual_result   text NOT NULL CHECK (char_length(actual_result) <= 1500),
  meaning         text CHECK (meaning IS NULL OR char_length(meaning) <= 1500),
  next_action     text CHECK (next_action IS NULL OR char_length(next_action) <= 1500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (validation_id, experiment_id)
);
CREATE TRIGGER idea_experiment_results_updated BEFORE UPDATE ON idea_experiment_results FOR EACH ROW EXECUTE FUNCTION set_updated_at();
