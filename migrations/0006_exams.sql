-- FSRS only: Leitner and SuperMemo 2 are gone. Kids no longer choose a
-- method; card states of other methods are dropped (they would start fresh
-- anyway). kids, lists, vocab, kid_lists, reviews and tests stay untouched.
DELETE FROM card_state WHERE algorithm != 'fsrs';
ALTER TABLE kids DROP COLUMN algorithm;

-- Tags on words, so one big list per subject can be split into parts
-- ("Seite 5", "Unit 1 · 8", "schwierig"). tag keeps the spelling, tag_key is
-- the case-insensitive key (unique per word).
CREATE TABLE vocab_tags (
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  tag_key TEXT NOT NULL,
  PRIMARY KEY (vocab_id, tag_key)
);
CREATE INDEX vocab_tags_key ON vocab_tags(tag_key);

-- Vokabeltests (exams) as goals, set by the parents via MCP. date is the
-- exam day (YYYY-MM-DD, German calendar day).
-- Owner model as for lists: family_id is the family that entered the test.
-- kid_id is the kid it is for; NULL for a class test (0008 adds class_id),
-- which applies to every kid of the class. Results always stay per kid.
CREATE TABLE exams (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  kid_id TEXT REFERENCES kids(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX exams_kid ON exams(kid_id, date);
CREATE INDEX exams_family ON exams(family_id, date);

-- The words of an exam, one row per asked direction (to_native | to_foreign).
CREATE TABLE exam_vocab (
  exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  PRIMARY KEY (exam_id, vocab_id, direction)
);
CREATE INDEX exam_vocab_vocab ON exam_vocab(vocab_id);

-- A "Probetest" (written photo test limited to an exam's words).
ALTER TABLE tests ADD COLUMN exam_id TEXT REFERENCES exams(id) ON DELETE SET NULL;

-- Learning rounds: the table comes from 0005_gamification.sql (points);
-- "Heute zu tun" also needs to know what a round was about. A to-do is one
-- round per language and practice style per day, so a round records:
--   list_id / exam_id  the list or exam it was limited to (NULL = several)
--   lang               the foreign language(s) of its words, comma-separated
--   style              written | oral (how the kid answered)
ALTER TABLE rounds ADD COLUMN list_id TEXT REFERENCES lists(id) ON DELETE SET NULL;
ALTER TABLE rounds ADD COLUMN exam_id TEXT REFERENCES exams(id) ON DELETE SET NULL;
ALTER TABLE rounds ADD COLUMN lang TEXT;
ALTER TABLE rounds ADD COLUMN style TEXT;

-- How an answer was given: written (paper, self-check) | oral (spoken,
-- checked by speech recognition) | photo (written test read from a photo).
-- NULL for answers given before this migration. The achievements "Beide
-- Modi" and "Aussprache-Profi" read it.
ALTER TABLE reviews ADD COLUMN style TEXT;
UPDATE reviews SET style = 'photo' WHERE mode = 'test';

-- Which direction the kid wants to practise: mixed (default; new words
-- receptive first, then mostly productive) | to_foreign | to_native. Lists
-- assigned in one direction only always keep that direction.
ALTER TABLE kids ADD COLUMN practice_direction TEXT NOT NULL DEFAULT 'mixed';
