-- tts_failures: which clip failed. side: foreign | native (the language side
-- of the word, or of the multiple-choice option); distractor_id: the option
-- (table distractors, migration 0027) when the clip was one. The spoken text
-- itself is not stored anywhere else: it is computed from the card text
-- (src/lib/tts-text.ts).
-- The table is rebuilt instead of ALTER TABLE ... ADD COLUMN: the shared
-- preview DB already has tts_failures.side from an earlier, since removed
-- migration (0026_speech_texts.sql), and ADD COLUMN side failed there with
-- "duplicate column name". The rebuild works with and without that column;
-- all rows are kept (old side values are not copied: only the preview DB had
-- them). No foreign keys point at tts_failures.
CREATE TABLE tts_failures_new (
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
  side TEXT,
  distractor_id TEXT,
  UNIQUE (lang, spoken)
);
INSERT INTO tts_failures_new (id, lang, spoken, text, cache_key, source, error, status,
  attempts, kid_id, list_id, vocab_id, count, first_at, last_at, resolved_at)
SELECT id, lang, spoken, text, cache_key, source, error, status,
  attempts, kid_id, list_id, vocab_id, count, first_at, last_at, resolved_at
FROM tts_failures;
DROP TABLE tts_failures;
ALTER TABLE tts_failures_new RENAME TO tts_failures;
CREATE INDEX tts_failures_open ON tts_failures(resolved_at, last_at);
