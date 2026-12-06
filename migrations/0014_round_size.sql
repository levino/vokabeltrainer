-- Rounds are capped by effort (src/lib/packages.ts): 10 answers by default,
-- at most 20. The old default (20) and anything larger becomes 10.
UPDATE kids SET session_size = 10 WHERE session_size >= 20 OR session_size < 1;
