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

INSERT OR IGNORE INTO students (id, family_id, name, emoji, color, new_words_per_day, words_per_round, created_at) VALUES
  ('demo-kid-mia', 'demo-family', 'Mia', '🦊', '#f59e0b', 10, 20, CAST(strftime('%s','now') AS INTEGER) * 1000 - 10 * 86400000),
  ('demo-kid-ben', 'demo-family', 'Ben', '🐼', '#10b981', 8, 15, CAST(strftime('%s','now') AS INTEGER) * 1000 - 10 * 86400000 + 1);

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

-- Mia learns English, Ben French (always asked German → foreign).
INSERT OR IGNORE INTO student_lists (student_id, list_id, active, created_at) VALUES
  ('demo-kid-mia', 'demo-list-en1', 1, 0),
  ('demo-kid-ben', 'demo-list-fr1', 1, 0);

-- Some learning history, relative to the time of the first seed (fixed ids:
-- a second run changes nothing). One finished practice session per kid and
-- day; the card states are worked out from these answers. Mia has met the
-- first 4 English words, Ben the first 5 French words.
-- (kid, word, answers, last result, first met days ago)
CREATE TABLE IF NOT EXISTS _seed_history (kid TEXT, word TEXT, reps INTEGER, last TEXT, first INTEGER);
INSERT INTO _seed_history VALUES
  ('demo-kid-mia', 'demo-en-01', 3, 'correct', 8),
  ('demo-kid-mia', 'demo-en-02', 2, 'correct', 8),
  ('demo-kid-mia', 'demo-en-03', 2, 'wrong', 8),
  ('demo-kid-mia', 'demo-en-04', 1, 'correct', 6),
  ('demo-kid-ben', 'demo-fr-01', 3, 'correct', 6),
  ('demo-kid-ben', 'demo-fr-02', 2, 'correct', 6),
  ('demo-kid-ben', 'demo-fr-03', 2, 'correct', 4),
  ('demo-kid-ben', 'demo-fr-04', 2, 'wrong', 4),
  ('demo-kid-ben', 'demo-fr-05', 1, 'almost', 2);
CREATE TABLE IF NOT EXISTS _seed_n (i INTEGER);
INSERT INTO _seed_n VALUES (1), (2), (3);

INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, started_at, finished_at)
SELECT DISTINCT 'demo-s-' || h.kid || '-' || (h.first - (n.i - 1) * 2), h.kid, 'oral', CASE WHEN h.kid = 'demo-kid-mia' THEN 'en' ELSE 'fr' END,
       t.now - (h.first - (n.i - 1) * 2) * 86400000 - 3600000, t.now - (h.first - (n.i - 1) * 2) * 86400000 - 3000000
FROM _seed_history h JOIN _seed_n n ON n.i <= h.reps, (SELECT CAST(strftime('%s','now') AS INTEGER) * 1000 AS now) t;

INSERT OR IGNORE INTO answers (id, student_id, vocab_id, session_id, at, format, result)
SELECT 'demo-a-' || h.word || '-' || n.i, h.kid, h.word, 'demo-s-' || h.kid || '-' || (h.first - (n.i - 1) * 2),
       s.started_at + 60000 + n.i * 1000 + length(h.word), 'oral', CASE WHEN n.i = h.reps THEN h.last ELSE 'correct' END
FROM _seed_history h JOIN _seed_n n ON n.i <= h.reps JOIN sessions s ON s.id = 'demo-s-' || h.kid || '-' || (h.first - (n.i - 1) * 2);

DROP TABLE _seed_history;
DROP TABLE _seed_n;

-- Mia has a vocabulary test in 5 days on the first 10 English words:
-- "Heute zu tun" marks English with the countdown and the round focuses on
-- these words.
INSERT OR IGNORE INTO exams (id, family_id, class_id, student_id, name, date, created_at)
VALUES ('demo-exam-en1', 'demo-family', NULL, 'demo-kid-mia', 'Vokabeltest Unit 1',
        date('now', '+5 days'), CAST(strftime('%s','now') AS INTEGER) * 1000);
INSERT OR IGNORE INTO exam_vocab (exam_id, vocab_id)
SELECT 'demo-exam-en1', id FROM vocab WHERE list_id = 'demo-list-en1' AND position <= 10;

-- Yesterday's to-do rounds (written and oral, over the words Mia knows), so
-- the week view shows a complete day for Mia.
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, started_at, finished_at, counted)
SELECT 'demo-round-' || r.column1, 'demo-kid-mia', r.column1, 'en', t.now - 86400000 - 600000, t.now - 86400000, 1
FROM (SELECT CAST(strftime('%s','now') AS INTEGER) * 1000 AS now) t, (VALUES ('written'), ('oral')) r;
INSERT OR IGNORE INTO session_words (session_id, position, vocab_id)
SELECT 'demo-round-' || r.column1, v.position, v.id
FROM vocab v, (VALUES ('written'), ('oral')) r WHERE v.list_id = 'demo-list-en1' AND v.position <= 4;
INSERT OR IGNORE INTO answers (id, student_id, vocab_id, session_id, at, format, given, result)
SELECT 'demo-round-' || r.column1 || '-' || v.position, 'demo-kid-mia', v.id, 'demo-round-' || r.column1,
       s.started_at + v.position * 20000, r.column1, v.foreign_text, 'correct'
FROM vocab v, (VALUES ('written'), ('oral')) r JOIN sessions s ON s.id = 'demo-round-' || r.column1
WHERE v.list_id = 'demo-list-en1' AND v.position <= 4;
