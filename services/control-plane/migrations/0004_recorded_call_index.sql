-- Recorded calls for replay (TD-24, §6.6). The interceptors write one object per call, and one per answer, under
-- the run's payload prefix (`recordedCallKey` in libs/contracts); the inputs stay there, in the tenant's prefix and
-- under the bucket's retention. This table becomes an index of them: which run, which environment, how many calls,
-- their object keys and when they were written. Nothing of a call's content is stored here; a replay reads the
-- objects with the tenant's `reader` session.
--
-- Until now the table held whole sessions, and nothing wrote it, so any row is a stand-in and goes. The owner is
-- subject to the table's forced row-level security and a migration has no tenant: lifted for this one statement,
-- inside the migration's transaction, and forced again at once.

ALTER TABLE recorded_sessions NO FORCE ROW LEVEL SECURITY;
DELETE FROM recorded_sessions;
ALTER TABLE recorded_sessions FORCE ROW LEVEL SECURITY;

-- contract: before the first deploy; no stage has run an earlier image
ALTER TABLE recorded_sessions DROP COLUMN session;
ALTER TABLE recorded_sessions RENAME COLUMN session_id TO run_id;
ALTER TABLE recorded_sessions RENAME COLUMN recorded_at TO indexed_at;
ALTER TABLE recorded_sessions
  ADD COLUMN call_count integer NOT NULL CHECK (call_count > 0),
  ADD COLUMN call_keys text[] NOT NULL,
  ADD COLUMN answer_keys text[] NOT NULL,
  ADD COLUMN first_call_at timestamptz NOT NULL,
  ADD COLUMN last_call_at timestamptz NOT NULL,
  -- The keys of at most the first 500 calls of a run are kept; `call_count` says how many there were.
  ADD CONSTRAINT recorded_sessions_count CHECK (cardinality(call_keys) BETWEEN 1 AND LEAST(call_count, 500)),
  ADD CONSTRAINT recorded_sessions_range CHECK (first_call_at <= last_call_at);

-- A replay reads the newest recordings of one environment.
CREATE INDEX recorded_sessions_newest ON recorded_sessions (tenant_id, environment, last_call_at DESC, run_id DESC);

COMMENT ON TABLE recorded_sessions IS
  'Index of the recorded calls of a run (TD-24): object keys and times only; the calls stay in the tenant''s prefix.';
