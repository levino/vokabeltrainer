-- Read-aloud clips that could not be made or played (src/lib/tts-failures.ts):
-- Azure synthesis failures in the queue consumer and the play route (after
-- their retries) and "Kein Ton verfügbar" reported by the browser. One row
-- per language + spoken (normalised, ttsText) text: count, first_at and
-- last_at sum up repeats; the other fields describe the latest failure.
-- source: 'queue' | 'endpoint' | 'client' (where it failed). resolved_at:
-- marked by the app admin (MCP tts_failures) or set when a re-queued clip was
-- made; a new failure opens the row again. No foreign keys on purpose (the
-- entry may outlive the word). Additive: nothing existing changes.
CREATE TABLE tts_failures (
  id TEXT PRIMARY KEY,
  lang TEXT NOT NULL,
  spoken TEXT NOT NULL,
  text TEXT NOT NULL,
  cache_key TEXT,
  source TEXT NOT NULL CHECK (source IN ('queue', 'endpoint', 'client')),
  error TEXT,
  status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  kid_id TEXT,
  list_id TEXT,
  vocab_id TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE (lang, spoken)
);
CREATE INDEX tts_failures_open ON tts_failures(resolved_at, last_at);
