-- Demo data for PREVIEW deployments only (D1 "vokabeltrainer-preview"; run by
-- `npm run deploy:preview`). Never run this against the production database.
-- Idempotent: fixed ids + INSERT OR IGNORE, so every preview build can re-run it.
--
-- The demo parent has oidc_sub "dev-parent", which is exactly what
-- /auth/dev-login uses, so the demo login lands in this family.

INSERT OR IGNORE INTO users (id, oidc_sub, email, name, created_at) VALUES
  ('demo-parent', 'dev-parent', 'parent@example.test', 'Test Elternteil', CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO families (id, name, created_at) VALUES
  ('demo-family', 'Familie Demo', CAST(strftime('%s','now') AS INTEGER) * 1000);

INSERT OR IGNORE INTO family_members (family_id, user_id, created_at) VALUES
  ('demo-family', 'demo-parent', 0);

INSERT OR IGNORE INTO kids (id, family_id, name, emoji, color, algorithm, daily_new_limit, session_size, created_at) VALUES
  ('demo-kid-mia', 'demo-family', 'Mia', '🦊', '#f59e0b', 'leitner', 10, 20, CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('demo-kid-ben', 'demo-family', 'Ben', '🐼', '#10b981', 'leitner', 8, 15, CAST(strftime('%s','now') AS INTEGER) * 1000 + 1);

INSERT OR IGNORE INTO lists (id, family_id, name, foreign_lang, native_lang, created_at) VALUES
  ('demo-list-en1', 'demo-family', 'Englisch – Unit 1', 'en', 'de', CAST(strftime('%s','now') AS INTEGER) * 1000),
  ('demo-list-fr1', 'demo-family', 'Französisch – Leçon 1', 'fr', 'de', CAST(strftime('%s','now') AS INTEGER) * 1000 + 1);

INSERT OR IGNORE INTO vocab (id, list_id, foreign_text, native_text, example, notes, position, created_at) VALUES
  ('demo-en-01', 'demo-list-en1', 'school', 'die Schule', 'I go to school by bus.', NULL, 1, 0),
  ('demo-en-02', 'demo-list-en1', 'teacher', 'der Lehrer / die Lehrerin', 'Our teacher is very nice.', NULL, 2, 0),
  ('demo-en-03', 'demo-list-en1', 'friend', 'der Freund / die Freundin', 'Tom is my best friend.', NULL, 3, 0),
  ('demo-en-04', 'demo-list-en1', 'classroom', 'das Klassenzimmer', 'Our classroom is big and bright.', NULL, 4, 0),
  ('demo-en-05', 'demo-list-en1', 'pencil', 'der Bleistift', 'Can I borrow your pencil, please?', NULL, 5, 0),
  ('demo-en-06', 'demo-list-en1', 'rubber', 'der Radiergummi', 'I need a rubber for my mistake.', 'AE: eraser', 6, 0),
  ('demo-en-07', 'demo-list-en1', 'schoolbag', 'die Schultasche', 'My schoolbag is very heavy today.', NULL, 7, 0),
  ('demo-en-08', 'demo-list-en1', 'exercise book', 'das Heft', 'Write the words in your exercise book.', NULL, 8, 0),
  ('demo-en-09', 'demo-list-en1', 'to read', 'lesen', 'I like to read comics.', 'read – read – read', 9, 0),
  ('demo-en-10', 'demo-list-en1', 'to write', 'schreiben', 'Please write your name on the paper.', 'write – wrote – written', 10, 0),
  ('demo-en-11', 'demo-list-en1', 'to listen', 'zuhören', 'Listen to the song, please.', NULL, 11, 0),
  ('demo-en-12', 'demo-list-en1', 'break', 'die Pause', 'We play football in the break.', NULL, 12, 0),
  ('demo-en-13', 'demo-list-en1', 'homework', 'die Hausaufgaben', 'I do my homework after lunch.', 'kein Plural!', 13, 0),
  ('demo-en-14', 'demo-list-en1', 'timetable', 'der Stundenplan', 'Look at the timetable: Maths is first.', NULL, 14, 0),
  ('demo-en-15', 'demo-list-en1', 'Welcome back!', 'Willkommen zurück!', 'Welcome back to school, everybody!', NULL, 15, 0),
  ('demo-fr-01', 'demo-list-fr1', 'bonjour', 'guten Tag / hallo', 'Bonjour, Madame Martin !', NULL, 1, 0),
  ('demo-fr-02', 'demo-list-fr1', 'salut', 'hallo / tschüss', 'Salut, ça va ?', 'unter Freunden', 2, 0),
  ('demo-fr-03', 'demo-list-fr1', 'au revoir', 'auf Wiedersehen', 'Au revoir et à demain !', NULL, 3, 0),
  ('demo-fr-04', 'demo-list-fr1', 'merci', 'danke', 'Merci beaucoup !', NULL, 4, 0),
  ('demo-fr-05', 'demo-list-fr1', 's''il te plaît', 'bitte (du)', 'Un crayon, s''il te plaît.', NULL, 5, 0),
  ('demo-fr-06', 'demo-list-fr1', 'oui', 'ja', 'Oui, j''aime le chocolat.', NULL, 6, 0),
  ('demo-fr-07', 'demo-list-fr1', 'non', 'nein', 'Non, merci.', NULL, 7, 0),
  ('demo-fr-08', 'demo-list-fr1', 'je m''appelle', 'ich heiße', 'Je m''appelle Ben.', NULL, 8, 0),
  ('demo-fr-09', 'demo-list-fr1', 'le copain', 'der Freund', 'Voilà mon copain Lucas.', 'la copine = die Freundin', 9, 0),
  ('demo-fr-10', 'demo-list-fr1', 'l''école (f)', 'die Schule', 'L''école commence à huit heures.', NULL, 10, 0);

-- Mia learns English in both directions, Ben French foreign→native.
INSERT OR IGNORE INTO kid_lists (kid_id, list_id, direction, active, created_at) VALUES
  ('demo-kid-mia', 'demo-list-en1', 'both', 1, 0),
  ('demo-kid-ben', 'demo-list-fr1', 'to_native', 1, 0);

-- Some learning progress, relative to the time of the first seed. Mia has seen
-- the first 8 English words (boxes 1–4, some due today), Ben the first 5
-- French words.
INSERT OR IGNORE INTO card_state
  (kid_id, vocab_id, direction, algorithm, state, due_at, reps, lapses, last_grade, last_reviewed_at, first_seen_at)
SELECT s.column1, s.column2, s.column3, 'leitner', '{"box":' || s.column4 || '}',
       t.now + s.column5 * 86400000, s.column6, s.column7, s.column8, t.now - 86400000, t.now - s.column9 * 86400000
FROM (SELECT CAST(strftime('%s','now') AS INTEGER) * 1000 AS now) t,
-- (kid, word, direction, box, due in days, reps, lapses, last grade, first seen days ago)
(VALUES
  ('demo-kid-mia', 'demo-en-01', 'to_native', 4, 5, 4, 0, 'good', 9),
  ('demo-kid-mia', 'demo-en-02', 'to_native', 3, 2, 3, 0, 'good', 9),
  ('demo-kid-mia', 'demo-en-03', 'to_native', 3, 0, 3, 0, 'good', 9),
  ('demo-kid-mia', 'demo-en-04', 'to_native', 2, 1, 3, 1, 'good', 7),
  ('demo-kid-mia', 'demo-en-05', 'to_native', 1, 0, 2, 1, 'again', 7),
  ('demo-kid-mia', 'demo-en-06', 'to_native', 2, 0, 2, 0, 'good', 5),
  ('demo-kid-mia', 'demo-en-07', 'to_native', 1, 0, 1, 0, 'hard', 3),
  ('demo-kid-mia', 'demo-en-08', 'to_native', 1, 0, 1, 0, 'good', 3),
  ('demo-kid-mia', 'demo-en-01', 'to_foreign', 3, 3, 3, 0, 'good', 8),
  ('demo-kid-mia', 'demo-en-02', 'to_foreign', 2, 0, 2, 0, 'good', 8),
  ('demo-kid-mia', 'demo-en-03', 'to_foreign', 1, 0, 2, 1, 'again', 8),
  ('demo-kid-mia', 'demo-en-04', 'to_foreign', 1, 1, 1, 0, 'good', 6),
  ('demo-kid-ben', 'demo-fr-01', 'to_native', 3, 2, 3, 0, 'good', 6),
  ('demo-kid-ben', 'demo-fr-02', 'to_native', 2, 0, 2, 0, 'good', 6),
  ('demo-kid-ben', 'demo-fr-03', 'to_native', 2, 1, 2, 0, 'good', 4),
  ('demo-kid-ben', 'demo-fr-04', 'to_native', 1, 0, 2, 1, 'again', 4),
  ('demo-kid-ben', 'demo-fr-05', 'to_native', 1, 0, 1, 0, 'hard', 2)
) s;

-- Review history (only once: reviews have no natural key).
INSERT INTO reviews (kid_id, vocab_id, direction, grade, mode, reviewed_at)
SELECT c.kid_id, c.vocab_id, c.direction,
       CASE WHEN n.i = c.reps THEN COALESCE(c.last_grade, 'good') WHEN (n.i + length(c.vocab_id)) % 4 = 0 THEN 'again' ELSE 'good' END,
       'learn',
       c.first_seen_at + (n.i - 1) * 86400000 + 17 * 3600000
FROM card_state c
JOIN (SELECT column1 AS i FROM (VALUES (1), (2), (3), (4))) n ON n.i <= c.reps
WHERE c.kid_id IN ('demo-kid-mia', 'demo-kid-ben')
  AND NOT EXISTS (SELECT 1 FROM reviews WHERE kid_id IN ('demo-kid-mia', 'demo-kid-ben'));
