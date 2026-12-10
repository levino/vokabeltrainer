-- Wörter entstehen über eine Warteschlange (vocab_queue).
--
-- Anlegen und Ändern eines Worts (MCP, Elternseiten, Klassenlisten) schreibt
-- nur hierher; in vocab stehen nur fertige Wörter. Ein Worker
-- (src/lib/vocab-queue.ts, 8 parallel) macht je Eintrag die
-- Multiple-Choice-Distraktoren (Haiku), die Vorlese-Clips beider Seiten und
-- aller Optionen (R2) und übernimmt das Wort dann in EINEM D1-Batch: vocab
-- anlegen/ändern, Distraktoren ersetzen, audio_clips schreiben, Tags anlegen,
-- Eintrag löschen. Fehler: attempts + 1, last_error, next_attempt_at mit
-- Backoff (und tts_failures). Die Elternansicht zeigt offene Einträge als
-- „wird vorbereitet“.

CREATE TABLE IF NOT EXISTS vocab_queue (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  -- NULL: ein neues Wort (es bekommt die id des Eintrags); sonst die Änderung dieses Worts.
  vocab_id TEXT REFERENCES vocab(id) ON DELETE CASCADE,
  foreign_text TEXT NOT NULL,
  native_text TEXT NOT NULL,
  example TEXT,
  notes TEXT,
  position INTEGER NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vocab_queue_next ON vocab_queue(next_attempt_at);
CREATE INDEX IF NOT EXISTS vocab_queue_list ON vocab_queue(list_id);
-- Höchstens eine offene Änderung je Wort (eine neue ersetzt sie).
CREATE UNIQUE INDEX IF NOT EXISTS vocab_queue_vocab ON vocab_queue(vocab_id) WHERE vocab_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS vocab_queue_created_by ON vocab_queue(created_by) WHERE created_by IS NOT NULL;

-- Tags eines neuen Worts (vocab_tags entsteht erst bei der Übernahme).
CREATE TABLE IF NOT EXISTS vocab_queue_tags (
  queue_id TEXT NOT NULL REFERENCES vocab_queue(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  tag_key TEXT NOT NULL,
  PRIMARY KEY (queue_id, tag_key)
);

-- Von Hand vorgegebene falsche Antworten (statt Haiku).
CREATE TABLE IF NOT EXISTS vocab_queue_distractors (
  queue_id TEXT NOT NULL REFERENCES vocab_queue(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (queue_id, position)
);

-- Ersetzt durch die Warteschlange.
ALTER TABLE vocab DROP COLUMN distractors_requested_at;
