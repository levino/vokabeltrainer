-- Tagessnapshots (plan section D, Befund 8): the day plan (daily_plans) is the
-- fixed record of a kid's day. New columns, readable without parsing the plan:
--  required: JSON array of the keys of the required to-dos ("en:written", …);
--  done:     JSON array of the keys of the rounds finished that day.
-- Week points and the streak are read from these fixed records, so a list or
-- language assigned later never changes a past day.
ALTER TABLE daily_plans ADD COLUMN required TEXT;
ALTER TABLE daily_plans ADD COLUMN done TEXT;

-- Plans of the first version: required = their to-dos (the test-day warm-up was optional).
UPDATE daily_plans SET required = (
  SELECT json_group_array(json_extract(t.value, '$.key')) FROM json_each(daily_plans.plan, '$.todos') t
  WHERE COALESCE(json_extract(t.value, '$.examKind'), '') != 'warmup'
) WHERE required IS NULL;

-- done from the rounds of that German day (UTC+1, UTC+2 from the last Sunday
-- of March to the last Sunday of October, 01:00 UTC – as in 0018).
UPDATE daily_plans SET done = COALESCE((
  SELECT json_group_array(k) FROM (
    SELECT DISTINCT r.lang || ':' || r.style AS k FROM rounds r
    WHERE r.kid_id = daily_plans.kid_id AND r.lang IS NOT NULL AND r.style IS NOT NULL AND instr(r.lang, ',') = 0
      AND date(r.finished_at / 1000 + CASE
        WHEN r.finished_at / 1000 >= CAST(strftime('%s', date(strftime('%Y', r.finished_at / 1000, 'unixepoch') || '-03-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
         AND r.finished_at / 1000 < CAST(strftime('%s', date(strftime('%Y', r.finished_at / 1000, 'unixepoch') || '-10-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
        THEN 7200 ELSE 3600 END, 'unixepoch') = daily_plans.date
  )
), '[]') WHERE done IS NULL;

-- Points (audit §3.3): there is no self-check any more – every answer is
-- checked by the app (multiple choice, speech recognition, photo). Answers
-- checked by the kid herself (style 'written', older clients) earn the same
-- 2 points whether right or wrong: no reward for ticking "richtig".
DROP TRIGGER IF EXISTS reviews_points;
CREATE TRIGGER reviews_points AFTER INSERT ON reviews
BEGIN
  INSERT OR IGNORE INTO points_ledger (kid_id, kind, ref, points, created_at)
  VALUES (NEW.kid_id, 'review', CAST(NEW.id AS TEXT),
          CASE WHEN COALESCE(NEW.style, 'written') = 'written' THEN 2
               WHEN NEW.grade = 'good' THEN 10 WHEN NEW.grade = 'hard' THEN 5 ELSE 2 END, NEW.reviewed_at);
END;
