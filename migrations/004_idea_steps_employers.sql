-- Business ideas carry resume-style keywords and a concrete $0 first step (shown in the frontend's Founder table).
-- AI-suggested job roles carry kinds of employers (never named companies) for the "Target companies" column.
ALTER TABLE business_opportunities
  ADD COLUMN keywords text[] NOT NULL DEFAULT '{}',
  ADD COLUMN first_step text;
ALTER TABLE job_opportunities
  ADD COLUMN employer_types text[] NOT NULL DEFAULT '{}';
