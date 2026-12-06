-- Der Tagesplan (src/lib/daily-plan.ts): what a kid's day holds – the to-dos
-- of "Heute zu tun", the new words and the test words to introduce – planned
-- once a day by the cron trigger (src/worker.ts) or lazily by the app.
-- date is the German calendar day (YYYY-MM-DD); plan is JSON (DayPlan).
-- Additive: nothing existing changes.
CREATE TABLE daily_plans (
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kid_id, date)
);
