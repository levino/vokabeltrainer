-- One rule for answers (audit §1.1): every graded answer moves its card, also
-- answers to cards that were not due (mode 'extra', older data). New columns:
--  last_seen_at:  latest time the card was on screen (any answer, also in-round repeats);
--  good_days:     different German calendar days, later than the day the card
--                 was met (first_seen_at), with a right answer (grade 'good');
--  last_good_day: the latest of those days (YYYY-MM-DD), so a day counts once.
-- Backfill from the review log; last_grade / last_reviewed_at now also
-- include the 'extra' answers. German day = UTC+1, UTC+2 from the last Sunday
-- of March to the last Sunday of October (01:00 UTC).
ALTER TABLE card_state ADD COLUMN last_seen_at INTEGER;
ALTER TABLE card_state ADD COLUMN good_days INTEGER NOT NULL DEFAULT 0;
ALTER TABLE card_state ADD COLUMN last_good_day TEXT;

CREATE TABLE _answers AS
  SELECT kid_id, vocab_id, direction, grade, reviewed_at,
         date(reviewed_at / 1000 + CASE
           WHEN reviewed_at / 1000 >= CAST(strftime('%s', date(strftime('%Y', reviewed_at / 1000, 'unixepoch') || '-03-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
            AND reviewed_at / 1000 < CAST(strftime('%s', date(strftime('%Y', reviewed_at / 1000, 'unixepoch') || '-10-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
           THEN 7200 ELSE 3600 END, 'unixepoch') AS day
  FROM reviews WHERE mode != 'practice';
CREATE INDEX _answers_card ON _answers(kid_id, vocab_id, direction, reviewed_at);

UPDATE card_state SET
  last_seen_at = COALESCE((SELECT MAX(r.reviewed_at) FROM reviews r
                           WHERE r.kid_id = card_state.kid_id AND r.vocab_id = card_state.vocab_id AND r.direction = card_state.direction), last_reviewed_at),
  last_grade = COALESCE((SELECT a.grade FROM _answers a
                         WHERE a.kid_id = card_state.kid_id AND a.vocab_id = card_state.vocab_id AND a.direction = card_state.direction
                         ORDER BY a.reviewed_at DESC LIMIT 1), last_grade),
  last_reviewed_at = COALESCE((SELECT MAX(a.reviewed_at) FROM _answers a
                               WHERE a.kid_id = card_state.kid_id AND a.vocab_id = card_state.vocab_id AND a.direction = card_state.direction), last_reviewed_at),
  good_days = (SELECT COUNT(DISTINCT a.day) FROM _answers a
               WHERE a.kid_id = card_state.kid_id AND a.vocab_id = card_state.vocab_id AND a.direction = card_state.direction AND a.grade = 'good'
                 AND a.day > (SELECT MIN(b.day) FROM _answers b
                              WHERE b.kid_id = card_state.kid_id AND b.vocab_id = card_state.vocab_id AND b.direction = card_state.direction)),
  last_good_day = (SELECT MAX(a.day) FROM _answers a
                   WHERE a.kid_id = card_state.kid_id AND a.vocab_id = card_state.vocab_id AND a.direction = card_state.direction AND a.grade = 'good'
                     AND a.day > (SELECT MIN(b.day) FROM _answers b
                                  WHERE b.kid_id = card_state.kid_id AND b.vocab_id = card_state.vocab_id AND b.direction = card_state.direction))
WHERE direction NOT LIKE 'conj:%';

UPDATE card_state SET last_seen_at = last_reviewed_at WHERE direction LIKE 'conj:%';

DROP TABLE _answers;
