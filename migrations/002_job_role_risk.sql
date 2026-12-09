-- AI-suggested roles carry an AI-disruption risk, resume keywords and a first portfolio step (shown in the frontend's jobs table).
-- Live listings are not rated: ai_risk stays NULL for them.
ALTER TABLE job_opportunities
  ADD COLUMN ai_risk text CHECK (ai_risk IN ('Low', 'Neutral', 'High')),
  ADD COLUMN keywords text[] NOT NULL DEFAULT '{}',
  ADD COLUMN first_step text;
