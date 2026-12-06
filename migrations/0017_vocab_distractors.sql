-- Multiple choice for new words (src/lib/distractors.ts): wrong options per
-- word and direction, made by Claude in the queue (tts-queue.ts) or given by
-- the parents (MCP). foreign_text/native_text are the texts they were made
-- for (stale after an edit). to_foreign / to_native are JSON arrays of wrong
-- foreign / native words. source: claude | parent | pending (job enqueued).
-- Additive: nothing existing changes.
CREATE TABLE vocab_distractors (
  vocab_id TEXT PRIMARY KEY REFERENCES vocab(id) ON DELETE CASCADE,
  foreign_text TEXT NOT NULL,
  native_text TEXT NOT NULL,
  to_foreign TEXT NOT NULL DEFAULT '[]',
  to_native TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
