-- Read-aloud reads stored text, not text from a URL: the spoken text of each
-- side of a word (src/lib/speech-texts.ts, normalised with speakableText for
-- the list's language), written by every path that writes a word (addVocab,
-- updateVocab, a list's languages changed). The clip route
-- GET /api/audio/<vocabId>/<side> reads it from here.
--   foreign_speech / native_speech: '' = nothing to read; NULL = not filled yet.
--   to_foreign_speech / to_native_speech: JSON arrays, the spoken text of each
--   entry of to_foreign / to_native (multiple-choice options read aloud).
-- No SQL backfill: the normaliser (regexes per language) cannot be written in
-- SQL. Existing rows stay NULL until the Worker fills them
-- (speech-texts.ts#fillSpeechTexts: queue job per word – scripts/backfill-tts.mjs
-- sends one for every word –, the daily cron, and a clip request that finds
-- NULL). A NULL is an error at play time („Kein Ton verfügbar“), never a
-- fallback to the card text.
-- tts_failures.side: which side of the word failed (foreign, native, foreign.2 …).
-- Additive: nothing existing changes.
ALTER TABLE vocab ADD COLUMN foreign_speech TEXT;
ALTER TABLE vocab ADD COLUMN native_speech TEXT;
ALTER TABLE vocab_distractors ADD COLUMN to_foreign_speech TEXT;
ALTER TABLE vocab_distractors ADD COLUMN to_native_speech TEXT;
ALTER TABLE tts_failures ADD COLUMN side TEXT;
