-- „Für den Test üben“: the typed training tests a kid does for an upcoming
-- Vokabeltest (src/lib/exam-practice.ts). Only a record for parents/MCP; it
-- does not touch card states, reviews or the plan. Additive: a new table only.
CREATE TABLE exam_practice (
  id TEXT PRIMARY KEY,
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  correct INTEGER NOT NULL,
  close INTEGER NOT NULL,
  total INTEGER NOT NULL,
  -- JSON [{vocabId, given, verdict: exact|close|wrong, note}]
  results TEXT NOT NULL
);
CREATE INDEX exam_practice_kid_exam ON exam_practice(kid_id, exam_id, created_at);
CREATE INDEX exam_practice_exam ON exam_practice(exam_id);
