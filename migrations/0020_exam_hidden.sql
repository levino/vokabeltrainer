-- Per-kid opt-out of a test: parents hide a (class) test for their own kid;
-- a hidden test is left out of that kid's rounds, plan, to-dos and start
-- page (db.examForKidSql). Additive: nothing existing changes. (That a class
-- test now only concerns kids who have its list assigned is a query change,
-- no data change.)
CREATE TABLE exam_hidden (
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kid_id, exam_id)
);
CREATE INDEX exam_hidden_exam ON exam_hidden(exam_id);
