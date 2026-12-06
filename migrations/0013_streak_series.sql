-- Streak badges at Fibonacci steps (3, 5, 8, 13, 21, 34, 55, 89, 144 days),
-- repeatable: every new streak that gets that far counts again (×2, ×3 …).
-- Plus a lifetime series of "Alles geschafft" days. See rules.ts.
ALTER TABLE kid_achievements ADD COLUMN times INTEGER NOT NULL DEFAULT 1;
-- When the badge was last earned (again); unlocked_at stays the first time.
ALTER TABLE kid_achievements ADD COLUMN last_at INTEGER;
UPDATE kid_achievements SET last_at = unlocked_at WHERE last_at IS NULL;

-- The old streak badges 7 and 30 map to the nearest lower new step, plus the
-- steps below them (nothing is taken away; streak-3 stays as it is). Their
-- points stay booked under the old codes.
INSERT OR IGNORE INTO kid_achievements (kid_id, code, unlocked_at, last_at, times)
  SELECT kid_id, 'streak-3', unlocked_at, unlocked_at, 1 FROM kid_achievements WHERE code IN ('streak-7', 'streak-30');
INSERT OR IGNORE INTO kid_achievements (kid_id, code, unlocked_at, last_at, times)
  SELECT kid_id, 'streak-5', unlocked_at, unlocked_at, 1 FROM kid_achievements WHERE code IN ('streak-7', 'streak-30');
INSERT OR IGNORE INTO kid_achievements (kid_id, code, unlocked_at, last_at, times)
  SELECT kid_id, 'streak-8', unlocked_at, unlocked_at, 1 FROM kid_achievements WHERE code = 'streak-30';
INSERT OR IGNORE INTO kid_achievements (kid_id, code, unlocked_at, last_at, times)
  SELECT kid_id, 'streak-13', unlocked_at, unlocked_at, 1 FROM kid_achievements WHERE code = 'streak-30';
INSERT OR IGNORE INTO kid_achievements (kid_id, code, unlocked_at, last_at, times)
  SELECT kid_id, 'streak-21', unlocked_at, unlocked_at, 1 FROM kid_achievements WHERE code = 'streak-30';
DELETE FROM kid_achievements WHERE code IN ('streak-7', 'streak-30');
