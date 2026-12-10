-- tts_failures: which clip failed. side: foreign | native (the language side
-- of the word, or of the multiple-choice option); distractor_id: the option
-- (table distractors, migration 0027) when the clip was one. The spoken text
-- itself is not stored anywhere else: it is computed from the card text
-- (src/lib/tts-text.ts). Additive: nothing existing changes.
ALTER TABLE tts_failures ADD COLUMN side TEXT;
ALTER TABLE tts_failures ADD COLUMN distractor_id TEXT;
