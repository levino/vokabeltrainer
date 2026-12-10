-- Nacharbeiten zum DB-Umbau (0028/0029).
--
-- sessions.counted: ob die beendete Runde zählt (mindestens die Hälfte der
-- Aufgaben beantwortet, packages.ts roundCounts), festgehalten beim Beenden.
-- „Tag erledigt“, Serie und Wochenziel lesen nur das.
-- Warum gespeichert und nicht berechnet: Wird eine Liste gelöscht,
-- verschwinden ihre Wörter mit ihren Antworten und session_words – die
-- Geschichte („an dem Tag erledigt“) darf sich dadurch nicht rückwirkend
-- ändern. Wie die Punkte (points_ledger) ist das eine Tatsache zum Zeitpunkt
-- des Beendens, kein abgeleiteter Wert.
ALTER TABLE sessions ADD COLUMN counted INTEGER NOT NULL DEFAULT 0 CHECK (counted IN (0, 1));

UPDATE sessions SET counted = 1
WHERE finished_at IS NOT NULL AND kind NOT IN ('legacy', 'practice', 'exam_training_test')
  AND (SELECT COUNT(*) FROM session_words w WHERE w.session_id = sessions.id AND w.intro = 0) > 0
  AND 2 * (SELECT COUNT(DISTINCT a.vocab_id) FROM answers a WHERE a.session_id = sessions.id AND (sessions.kind <> 'daily_written' OR a.given IS NOT NULL))
      >= (SELECT COUNT(*) FROM session_words w WHERE w.session_id = sessions.id AND w.intro = 0);

CREATE INDEX IF NOT EXISTS sessions_counted ON sessions(student_id, finished_at) WHERE counted = 1;

-- Verbformen eines Verbs, das noch in der Warteschlange steht (add_conjugation
-- mit einem neuen Verb): sie kommen bei der Übernahme des Worts nach
-- verb_forms – Verben entstehen wie alle Wörter nur über vocab_queue.
CREATE TABLE IF NOT EXISTS vocab_queue_verb_forms (
  queue_id TEXT NOT NULL REFERENCES vocab_queue(id) ON DELETE CASCADE,
  tense TEXT NOT NULL,
  row TEXT NOT NULL,
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  cue TEXT NOT NULL,
  source TEXT NOT NULL,
  verified_at INTEGER,
  notes TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (queue_id, tense, row)
);
