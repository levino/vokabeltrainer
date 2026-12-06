-- Written tests ("Test schreiben"): the kid writes ~8 answers on paper and
-- photographs the sheet; Claude reads the handwriting, the app grades it.
-- The photo itself is never stored.
--   items:   JSON [{n, vocab_id, direction, prompt, expected, lang}]
--            (lang = language of the expected answer)
--   results: JSON [{n, read, legible, auto, grade}] – after reading the photo
--            (auto = app's grade) and, once finished, the kid's final grades
--   source:  photo | self (corrected by the kid without the photo)
CREATE TABLE tests (
  id TEXT PRIMARY KEY,
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  items TEXT NOT NULL,
  results TEXT,
  source TEXT,
  -- photos read so far (capped, each one is a paid API call)
  reads INTEGER NOT NULL DEFAULT 0,
  score INTEGER,
  total INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX tests_kid ON tests(kid_id, created_at);
