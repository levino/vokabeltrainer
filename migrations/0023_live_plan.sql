-- "Heute zu tun" is computed live (src/lib/plan.ts, db.ts#kidTodos); nothing
-- is planned at night any more. Three parts:
--
-- 1. day_records: the record of a kid's day – the required to-dos (keys
--    "en:written", …) and the to-dos done. Written while the day runs (when
--    the to-dos are computed, when a round is finished) and closed by the
--    night run (src/worker.ts → db.ts#closeDays, 03:00 in Germany): from
--    closed_at on it never changes. Week view, streak and the parents'
--    traffic light read these records for past days.
CREATE TABLE day_records (
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  required TEXT NOT NULL DEFAULT '[]',
  done TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  PRIMARY KEY (kid_id, date)
);

-- The history of the old fixed day plans (0016, 0021) is kept: past days
-- closed, today's record stays open. The German day is UTC+1 in December,
-- when this runs. daily_plans itself is no longer read or written.
INSERT OR IGNORE INTO day_records (kid_id, date, required, done, updated_at, closed_at)
SELECT kid_id, date, COALESCE(required, '[]'), COALESCE(done, '[]'), created_at,
       CASE WHEN date < date('now', '+1 hour') THEN created_at ELSE NULL END
FROM daily_plans;

-- 2. task_rounds: a round of "Heute zu tun" (multiple choice or oral) is made
--    when the kid taps it: words chosen, cards with their contents copied,
--    then resumed where the kid left off – only on that day. id is also the
--    id of the finished round in `rounds`. progress is JSON (learn.ts).
CREATE TABLE task_rounds (
  id TEXT PRIMARY KEY,
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  task TEXT NOT NULL,
  lang TEXT NOT NULL,
  style TEXT NOT NULL,
  cards TEXT NOT NULL,
  tasks INTEGER NOT NULL,
  exam_id TEXT,
  exam_words INTEGER NOT NULL DEFAULT 0,
  progress TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- At most one open round per kid, day and to-do (two taps at once make one).
CREATE UNIQUE INDEX task_rounds_open ON task_rounds (kid_id, date, task) WHERE status = 'open';

-- 3. Per-kid settings (MCP update_kid), NULL = default:
--    plan_langs:  JSON array of the languages to learn (default: all of the active lists);
--    plan_styles: JSON array of the task types (mc, written, oral; default: all).
--    New words per day (and language) is daily_new_limit (default 10), the
--    round size session_size (default 10).
ALTER TABLE kids ADD COLUMN plan_langs TEXT;
ALTER TABLE kids ADD COLUMN plan_styles TEXT;
