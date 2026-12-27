-- The website's own records (accounts, journeys, validations, plans, …), which it used to keep in local files.
-- Only the website's server can reach them, through /api/v1/store (see src/modules/store.ts).
-- `doc` is json, not jsonb: jsonb reorders keys, and the website shows some objects in their original order.
CREATE TABLE web_documents (
  collection  text NOT NULL CHECK (collection IN ('sessions','users','validations','pitches','plans','portfolios','waitlist')),
  id          text NOT NULL CHECK (id ~ '^[A-Za-z0-9_-]{6,80}$'),
  user_id     text,
  session_id  text,
  email       text,
  doc         json NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (collection, id)
);
-- One account per email address, even when two sign-ups arrive at the same moment.
CREATE UNIQUE INDEX web_documents_account_email ON web_documents (email) WHERE collection = 'users';
CREATE INDEX web_documents_user_idx ON web_documents (collection, user_id) WHERE user_id IS NOT NULL;
CREATE INDEX web_documents_session_idx ON web_documents (collection, session_id) WHERE session_id IS NOT NULL;

CREATE TABLE web_events (
  id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event  text NOT NULL CHECK (char_length(event) BETWEEN 1 AND 60),
  at     timestamptz NOT NULL DEFAULT now(),
  props  jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX web_events_event_idx ON web_events (event, at);
