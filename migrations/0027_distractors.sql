-- Multiple-choice distractors as rows instead of JSON arrays: one row per
-- wrong answer option (src/lib/distractors.ts). direction: the card direction
-- the option is for (to_foreign: a wrong foreign word, to_native: a wrong
-- native word); position: order as made or given. model: exact model id that
-- made the option; NULL = given by hand (parents, MCP).
-- No copy of the word's text: when a word's text changes its distractors are
-- deleted and made again (db.ts#updateVocab, queue job "distractors").
-- vocab.distractors_requested_at: when a distractor job was last queued for
-- the word (a word without rows is not queued again within a day).
CREATE TABLE distractors (
  id TEXT PRIMARY KEY,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('to_foreign', 'to_native')),
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  model TEXT,
  UNIQUE (vocab_id, direction, position)
);
CREATE INDEX distractors_vocab_direction ON distractors (vocab_id, direction);

ALTER TABLE vocab ADD COLUMN distractors_requested_at INTEGER;

-- Existing options: only rows that fit the word as it is now (not pending, made
-- for the current text); stale ones are dropped and made again. Order kept
-- (position = index in the old array). model: the generator used
-- claude-sonnet-5-5 until commit 4021244 (2026-12-08 10:29:27 UTC =
-- 1796725767000 ms), claude-haiku-5-5 since; source 'parent' = by hand (NULL).
INSERT INTO distractors (id, vocab_id, direction, position, text, model)
SELECT lower(hex(randomblob(16))), d.vocab_id, x.direction, CAST(j.key AS INTEGER), j.value,
       CASE WHEN d.source = 'parent' THEN NULL
            WHEN d.updated_at < 1796725767000 THEN 'claude-sonnet-5-5'
            ELSE 'claude-haiku-5-5' END
FROM vocab_distractors d
JOIN vocab v ON v.id = d.vocab_id AND v.foreign_text = d.foreign_text AND v.native_text = d.native_text
JOIN (SELECT 'to_foreign' AS direction UNION ALL SELECT 'to_native') x
JOIN json_each(CASE x.direction WHEN 'to_foreign' THEN d.to_foreign ELSE d.to_native END) j
WHERE d.source <> 'pending' AND j.type = 'text';

-- A queued job stays "queued" (not queued again within a day).
UPDATE vocab SET distractors_requested_at =
  (SELECT d.updated_at FROM vocab_distractors d WHERE d.vocab_id = vocab.id AND d.source = 'pending' AND d.foreign_text = vocab.foreign_text AND d.native_text = vocab.native_text)
WHERE id IN (SELECT vocab_id FROM vocab_distractors WHERE source = 'pending');

DROP TABLE vocab_distractors;
