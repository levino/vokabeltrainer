-- Datenbank-Umbau (Zielbild „Datenmodell“): Zeilen statt JSON, answers als
-- Quelle der Wahrheit, abgeleitete Werte werden berechnet statt gespeichert,
-- Fremdschlüssel bekommen Indizes. Ein Lauf in einer Datei.
--
-- Umbenennungen laufen über ALTER TABLE … RENAME (SQLite passt dabei die
-- REFERENCES-Klauseln der anderen Tabellen mit an). Kein DROP einer Tabelle,
-- auf die noch Fremdschlüssel mit ON DELETE CASCADE zeigen: ein DROP TABLE
-- löscht implizit alle Zeilen und würde die Kaskaden auslösen.
--
-- Übernommene Daten:
--  kids → students (plan_langs/plan_styles → student_languages/student_task_types;
--    practice_direction entfällt, war tot), kid_lists → student_lists (direction
--    entfällt, war immer to_foreign), kid_achievements → student_achievements,
--    class_kids → class_students, *.kid_id → student_id.
--  task_rounds, rounds, tests, exam_practice → sessions + session_words.
--  reviews, die JSON-Ergebnisse von tests und exam_practice → answers
--    (reviews.id bleibt answers.id: points_ledger.ref der Antwortpunkte gilt weiter).
--    Zuordnung: Testantworten (mode test) → der Foto-Test; sonst die Runde, in
--    deren Zeitfenster [Start, Ende + 5 s] die Antwort fällt (bei Überlappung
--    die zuletzt begonnene); übrige → eine Altdaten-Session (kind 'legacy') pro
--    Kind und deutschem Kalendertag.
--  conj_reviews → conj_answers; card_state entfällt (wird aus den Antworten berechnet).
--  day_records.required → day_tasks (done wird berechnet); daily_plans entfällt (tot).
--  audit_log.summary → audit_changes; problem_reports.context_json → Spalten
--    (+ problem_report_clips, problem_report_weak_words).
--  reviews.client_id entfällt (seit dem Rückbau des Offline-Modus immer NULL).
PRAGMA defer_foreign_keys = true;

DROP TRIGGER IF EXISTS reviews_points;
DROP TRIGGER IF EXISTS tests_points;

-- ───────────────────────────── students ─────────────────────────────
ALTER TABLE kids RENAME TO students;
ALTER TABLE students RENAME COLUMN daily_new_limit TO new_words_per_day;
ALTER TABLE students RENAME COLUMN session_size TO words_per_round;
DROP INDEX IF EXISTS kids_family;
CREATE INDEX IF NOT EXISTS students_family ON students(family_id);

-- Was ein Kind üben soll; keine Zeilen = alles (Standard).
CREATE TABLE IF NOT EXISTS student_languages (
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  lang TEXT NOT NULL,
  PRIMARY KEY (student_id, lang)
);
CREATE TABLE IF NOT EXISTS student_task_types (
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  task_type TEXT NOT NULL CHECK (task_type IN ('mc', 'written', 'oral')),
  PRIMARY KEY (student_id, task_type)
);
INSERT OR IGNORE INTO student_languages (student_id, lang)
SELECT s.id, lower(trim(j.value)) FROM students s, json_each(s.plan_langs) j
WHERE s.plan_langs IS NOT NULL AND json_valid(s.plan_langs) AND j.type = 'text' AND trim(j.value) <> '';
INSERT OR IGNORE INTO student_task_types (student_id, task_type)
SELECT s.id, j.value FROM students s, json_each(s.plan_styles) j
WHERE s.plan_styles IS NOT NULL AND json_valid(s.plan_styles) AND j.value IN ('mc', 'written', 'oral');
ALTER TABLE students DROP COLUMN practice_direction;
ALTER TABLE students DROP COLUMN plan_langs;
ALTER TABLE students DROP COLUMN plan_styles;

ALTER TABLE kid_lists RENAME TO student_lists;
ALTER TABLE student_lists RENAME COLUMN kid_id TO student_id;
ALTER TABLE student_lists DROP COLUMN direction;
CREATE INDEX IF NOT EXISTS student_lists_list ON student_lists(list_id);

-- ───────────────────────────── nur noch Deutsch → Fremdsprache ─────────────────────────────
-- exam_vocab.direction (war immer to_foreign) und die Distraktoren für Fremdsprache → Deutsch
-- entfallen. Beide Tabellen haben (noch) keine Kindtabellen: Neubau gefahrlos.
CREATE TABLE IF NOT EXISTS exam_vocab_new (
  exam_id TEXT NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  PRIMARY KEY (exam_id, vocab_id)
);
INSERT OR IGNORE INTO exam_vocab_new (exam_id, vocab_id) SELECT exam_id, vocab_id FROM exam_vocab;
DROP TABLE exam_vocab;
ALTER TABLE exam_vocab_new RENAME TO exam_vocab;
CREATE INDEX IF NOT EXISTS exam_vocab_vocab ON exam_vocab(vocab_id);

CREATE TABLE IF NOT EXISTS distractors_new (
  id TEXT PRIMARY KEY,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  text TEXT NOT NULL,
  model TEXT,
  UNIQUE (vocab_id, position)
);
INSERT OR IGNORE INTO distractors_new (id, vocab_id, position, text, model)
SELECT id, vocab_id, position, text, model FROM distractors WHERE direction = 'to_foreign';
DROP TABLE distractors;
ALTER TABLE distractors_new RENAME TO distractors;

ALTER TABLE kid_achievements RENAME TO student_achievements;
ALTER TABLE student_achievements RENAME COLUMN kid_id TO student_id;

ALTER TABLE class_kids RENAME TO class_students;
ALTER TABLE class_students RENAME COLUMN kid_id TO student_id;
DROP INDEX IF EXISTS class_kids_kid;
CREATE INDEX IF NOT EXISTS class_students_student ON class_students(student_id);

ALTER TABLE exam_hidden RENAME COLUMN kid_id TO student_id;

ALTER TABLE exams RENAME COLUMN kid_id TO student_id;
DROP INDEX IF EXISTS exams_kid;
CREATE INDEX IF NOT EXISTS exams_student ON exams(student_id, date);

ALTER TABLE points_ledger RENAME COLUMN kid_id TO student_id;
DROP INDEX IF EXISTS points_ledger_kid;
CREATE INDEX IF NOT EXISTS points_ledger_student ON points_ledger(student_id, created_at);

ALTER TABLE audit_log RENAME COLUMN kid_id TO student_id;

CREATE INDEX IF NOT EXISTS family_members_user ON family_members(user_id);

-- ───────────────────────────── sessions ─────────────────────────────
-- Ein Durchgang, in dem Antworten entstehen. kind:
--  daily_mc / daily_oral / daily_written – Aufgaben von „Heute zu tun“ (daily_written = Foto-Test);
--  mc / oral / written / round – freie Runden („Noch eine Runde“, Liste, Tag, Altdaten);
--  practice – Übung nach dem Foto-Test (zählt nicht für die Planung);
--  exam_training_test – Trainings-Test „Für den Test üben“ (zählt nicht für die Planung);
--  legacy – Altdaten-Antworten ohne zugehörige Runde.
-- lang: Fremdsprache der Aufgabe (Schlüssel „lang:Aufgabenart“). finished_at:
-- beendet (gemeldet bzw. Foto-Test „Fertig“); NULL = offen, am selben Tag fortsetzbar.
-- Ob eine beendete Runde zählt, wird aus answers und session_words berechnet.
-- day: deutscher Kalendertag von started_at (berechnet, nicht gespeichert;
-- MEZ, MESZ ab letztem Sonntag im März bis letztem Sonntag im Oktober, 01:00 UTC).
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('daily_mc', 'daily_oral', 'daily_written', 'mc', 'oral', 'written', 'round', 'practice', 'exam_training_test', 'legacy')),
  lang TEXT,
  exam_id TEXT REFERENCES exams(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  -- Foto-Test: gelesene Fotos (jedes ist ein bezahlter API-Aufruf, gedeckelt)
  photo_reads INTEGER NOT NULL DEFAULT 0,
  day TEXT GENERATED ALWAYS AS (date(started_at / 1000 + CASE
    WHEN started_at / 1000 >= CAST(strftime('%s', date(strftime('%Y', started_at / 1000, 'unixepoch') || '-03-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
     AND started_at / 1000 < CAST(strftime('%s', date(strftime('%Y', started_at / 1000, 'unixepoch') || '-10-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
    THEN 7200 ELSE 3600 END, 'unixepoch')) VIRTUAL
);
CREATE INDEX IF NOT EXISTS sessions_student ON sessions(student_id, started_at);
CREATE INDEX IF NOT EXISTS sessions_exam ON sessions(exam_id) WHERE exam_id IS NOT NULL;
-- Höchstens eine offene Runde pro Aufgabe und Tag (zwei Taps gleichzeitig ergeben eine).
CREATE UNIQUE INDEX IF NOT EXISTS sessions_open_task ON sessions(student_id, kind, lang, day) WHERE finished_at IS NULL AND kind IN ('daily_mc', 'daily_oral', 'daily_written');

-- Die Wörter einer Runde in ihrer Reihenfolge. intro: „Kennenlernen“-Karte
-- (Fremdsprache → Deutsch, keine Aufgabe); practice: als Übung gefragt (zählt
-- nicht für die Planung).
CREATE TABLE IF NOT EXISTS session_words (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  intro INTEGER NOT NULL DEFAULT 0 CHECK (intro IN (0, 1)),
  practice INTEGER NOT NULL DEFAULT 0 CHECK (practice IN (0, 1)),
  PRIMARY KEY (session_id, position)
);
CREATE INDEX IF NOT EXISTS session_words_vocab ON session_words(vocab_id);

-- Eine Zeile pro Antwort zu einem Wort (immer Deutsch → Fremdsprache). id: vom
-- Client erzeugt (UUID) – eine von der Outbox wiederholte Antwort ist „schon da“
-- (Altdaten: die alte reviews.id als Text). format: mc | typed | oral |
-- handwritten (Foto) | written (Altdaten: auf Papier, selbst kontrolliert) |
-- NULL (Altdaten, unbekannt). given: die tatsächliche Antwort (gewählte Option,
-- erkannter Text, gelesene Handschrift; NULL = nichts/unbekannt). distractor_id:
-- gewählte falsche MC-Option. result: correct | almost | wrong.
-- Ob eine Antwort für die Wiederholungsplanung zählt, wird berechnet (View
-- learning_answers): nur die erste Antwort eines Worts in einer Runde, nicht in
-- Übungsrunden (kind practice), nicht für Übungswörter der Runde
-- (session_words.practice), nicht in Trainings-Tests, im Foto-Test erst mit „Fertig“.
CREATE TABLE IF NOT EXISTS answers (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  format TEXT CHECK (format IN ('mc', 'typed', 'oral', 'handwritten', 'written')),
  given TEXT,
  distractor_id TEXT REFERENCES distractors(id) ON DELETE SET NULL,
  result TEXT NOT NULL CHECK (result IN ('correct', 'almost', 'wrong'))
);
CREATE INDEX IF NOT EXISTS answers_student_vocab ON answers(student_id, vocab_id, at);
CREATE INDEX IF NOT EXISTS answers_student_at ON answers(student_id, at);
CREATE INDEX IF NOT EXISTS answers_session ON answers(session_id, vocab_id, at);
CREATE INDEX IF NOT EXISTS answers_vocab ON answers(vocab_id);
CREATE INDEX IF NOT EXISTS answers_distractor ON answers(distractor_id) WHERE distractor_id IS NOT NULL;

-- Verbformen (experimentell): eine Zeile pro Antwort zu einer Form; die Form
-- per Fremdschlüssel auf verb_forms. mode: learn | extra (Form war nicht fällig).
CREATE TABLE IF NOT EXISTS conj_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL,
  tense TEXT NOT NULL,
  row TEXT NOT NULL,
  at INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('correct', 'wrong')),
  mode TEXT NOT NULL DEFAULT 'learn' CHECK (mode IN ('learn', 'extra')),
  FOREIGN KEY (vocab_id, tense, row) REFERENCES verb_forms(vocab_id, tense, row) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS conj_answers_student ON conj_answers(student_id, vocab_id, at);
CREATE INDEX IF NOT EXISTS conj_answers_form ON conj_answers(vocab_id, tense, row);

-- Hilfstabellen für die Übernahme.
DROP TABLE IF EXISTS _mig_win;
DROP TABLE IF EXISTS _mig_ra;
DROP TABLE IF EXISTS _mig_legacy;
DROP TABLE IF EXISTS _mig_move;
CREATE TABLE _mig_win (session_id TEXT, student_id TEXT, start INTEGER, stop INTEGER, test INTEGER);
CREATE TABLE _mig_ra (review_id INTEGER PRIMARY KEY, session_id TEXT, at INTEGER, vocab_id TEXT, counts INTEGER);

-- 1. Runden von „Heute zu tun“ (task_rounds; die beendeten stehen mit gleicher id auch in rounds).
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, exam_id, started_at, finished_at)
SELECT t.id, t.kid_id, 'daily_' || t.style, t.lang,
       (SELECT e.id FROM exams e WHERE e.id = t.exam_id), t.created_at,
       COALESCE((SELECT r.finished_at FROM rounds r WHERE r.id = t.id), CASE WHEN t.status = 'done' THEN t.updated_at END)
FROM task_rounds t WHERE t.style IN ('mc', 'oral') AND t.kid_id IN (SELECT id FROM students);
INSERT OR IGNORE INTO session_words (session_id, position, vocab_id, intro, practice)
SELECT t.id, CAST(c.key AS INTEGER) + 1, json_extract(c.value, '$.vocabId'),
       CASE WHEN json_extract(c.value, '$.intro') THEN 1 ELSE 0 END,
       CASE WHEN json_extract(c.value, '$.practice') THEN 1 ELSE 0 END
FROM task_rounds t JOIN sessions s ON s.id = t.id, json_each(t.cards) c
WHERE json_valid(t.cards) AND json_extract(c.value, '$.vocabId') IN (SELECT id FROM vocab);
INSERT INTO _mig_win SELECT t.id, t.kid_id, t.created_at, COALESCE((SELECT r.finished_at FROM rounds r WHERE r.id = t.id), t.updated_at) + 5000, 0
FROM task_rounds t JOIN sessions s ON s.id = t.id;

-- 2. Foto-Tests (tests). lang: die Fremdsprache der Liste des ersten Worts.
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, exam_id, started_at, finished_at, photo_reads)
SELECT t.id, t.kid_id, 'daily_written',
       COALESCE((SELECT l.foreign_lang FROM vocab v JOIN lists l ON l.id = v.list_id WHERE v.id = json_extract(t.items, '$[0].vocab_id')),
                json_extract(t.items, '$[0].lang')),
       (SELECT e.id FROM exams e WHERE e.id = t.exam_id), t.created_at, t.finished_at, t.reads
FROM tests t WHERE t.kid_id IN (SELECT id FROM students);
INSERT OR IGNORE INTO session_words (session_id, position, vocab_id)
SELECT t.id, json_extract(i.value, '$.n'), json_extract(i.value, '$.vocab_id')
FROM tests t JOIN sessions s ON s.id = t.id, json_each(t.items) i
WHERE json_valid(t.items) AND json_extract(i.value, '$.vocab_id') IN (SELECT id FROM vocab);
INSERT INTO _mig_win SELECT t.id, t.kid_id, t.created_at, COALESCE(t.finished_at, t.created_at) + 5000, 1
FROM tests t JOIN sessions s ON s.id = t.id;

-- 3. Übrige beendete Runden (rounds). Die Zeile „test-<id>“ eines Foto-Tests ist der Test selbst.
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, exam_id, started_at, finished_at)
SELECT r.id, r.kid_id,
       CASE WHEN r.mode = 'test' THEN 'written' WHEN r.style IN ('mc', 'oral', 'written') THEN r.style ELSE 'round' END,
       CASE WHEN instr(r.lang, ',') = 0 THEN r.lang END,
       (SELECT e.id FROM exams e WHERE e.id = r.exam_id), r.started_at, r.finished_at
FROM rounds r
WHERE r.kid_id IN (SELECT id FROM students)
  AND NOT (r.id LIKE 'test-%' AND substr(r.id, 6) IN (SELECT id FROM tests))
  AND r.id NOT IN (SELECT id FROM task_rounds);
INSERT INTO _mig_win SELECT r.id, r.kid_id, r.started_at, r.finished_at + 5000, 0
FROM rounds r JOIN sessions s ON s.id = r.id
WHERE r.id NOT IN (SELECT id FROM task_rounds);

-- 4. Jede Antwort ihrer Runde zuordnen.
INSERT INTO _mig_ra (review_id, session_id, at, vocab_id, counts)
SELECT r.id, (SELECT w.session_id FROM _mig_win w
              WHERE w.student_id = r.kid_id AND w.test = CASE WHEN r.mode = 'test' THEN 1 ELSE 0 END
                AND r.reviewed_at BETWEEN w.start AND w.stop
              ORDER BY w.start DESC LIMIT 1),
       r.reviewed_at, r.vocab_id, CASE WHEN r.mode = 'practice' OR r.direction <> 'to_foreign' THEN 0 ELSE 1 END
FROM reviews r WHERE r.kid_id IN (SELECT id FROM students) AND r.vocab_id IN (SELECT id FROM vocab);
-- Übrige: eine Altdaten-Session pro Kind und deutschem Tag (id legacy-<kind>-<Tag>).
CREATE TABLE _mig_legacy AS
SELECT r.id AS review_id, r.kid_id, r.reviewed_at,
       'legacy-' || r.kid_id || '-' || date(r.reviewed_at / 1000 + CASE
         WHEN r.reviewed_at / 1000 >= CAST(strftime('%s', date(strftime('%Y', r.reviewed_at / 1000, 'unixepoch') || '-03-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
          AND r.reviewed_at / 1000 < CAST(strftime('%s', date(strftime('%Y', r.reviewed_at / 1000, 'unixepoch') || '-10-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
         THEN 7200 ELSE 3600 END, 'unixepoch') AS session_id
FROM reviews r JOIN _mig_ra a ON a.review_id = r.id WHERE a.session_id IS NULL;
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, started_at, finished_at)
SELECT session_id, kid_id, 'legacy', NULL, MIN(reviewed_at), MAX(reviewed_at) FROM _mig_legacy GROUP BY session_id, kid_id;
UPDATE _mig_ra SET session_id = (SELECT l.session_id FROM _mig_legacy l WHERE l.review_id = _mig_ra.review_id) WHERE session_id IS NULL;

-- Ob eine Antwort zählt, ist ab jetzt berechnet (erste Antwort eines Worts in
-- der Runde, siehe learning_answers). Damit für jede alte Antwort dasselbe
-- herauskommt wie gespeichert:
--  a) nicht zählende Antworten (mode practice, Richtung Fremdsprache → Deutsch)
--     vor der ersten zählenden Antwort zum Wort in ihrer Runde („Kennenlernen“-
--     Karten) kommen in eine Übungs-Session pro Kind und Tag (kind practice, id
--     legacy-practice-<kind>-<Tag>); hat das Wort in der Runde gar keine zählende
--     Antwort, bleibt sie, und das Wort ist ein Übungswort der Runde
--     (session_words.practice = 1, z. B. alte Runden Fremdsprache → Deutsch);
--  b) eine zählende Antwort, vor der in ihrer Runde schon eine zählende zum
--     selben Wort steht (ältere Abläufe), bekommt eine eigene Altdaten-Session
--     (id legacy-r<review-id>).
CREATE TABLE _mig_move AS
SELECT m.review_id, m.counts, r.kid_id, r.reviewed_at FROM _mig_ra m JOIN reviews r ON r.id = m.review_id
WHERE (m.counts = 0 AND EXISTS (SELECT 1 FROM _mig_ra e WHERE e.session_id = m.session_id AND e.vocab_id = m.vocab_id AND e.counts = 1)
                    AND NOT EXISTS (SELECT 1 FROM _mig_ra e WHERE e.session_id = m.session_id AND e.vocab_id = m.vocab_id AND e.counts = 1
                                     AND (e.at < m.at OR (e.at = m.at AND e.review_id < m.review_id))))
   OR (m.counts = 1 AND EXISTS (SELECT 1 FROM _mig_ra e WHERE e.session_id = m.session_id AND e.vocab_id = m.vocab_id AND e.counts = 1
                                 AND (e.at < m.at OR (e.at = m.at AND e.review_id < m.review_id))));
UPDATE _mig_move SET kid_id = CASE WHEN counts = 1 THEN 'legacy-r' || review_id ELSE 'legacy-practice-' || kid_id || '-' || date(reviewed_at / 1000 + CASE
         WHEN reviewed_at / 1000 >= CAST(strftime('%s', date(strftime('%Y', reviewed_at / 1000, 'unixepoch') || '-03-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
          AND reviewed_at / 1000 < CAST(strftime('%s', date(strftime('%Y', reviewed_at / 1000, 'unixepoch') || '-10-31', '-6 days', 'weekday 0')) AS INTEGER) + 3600
         THEN 7200 ELSE 3600 END, 'unixepoch') END;
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, started_at, finished_at)
SELECT m.kid_id, r.kid_id, CASE WHEN m.counts = 1 THEN 'legacy' ELSE 'practice' END, NULL, MIN(r.reviewed_at), MAX(r.reviewed_at)
FROM _mig_move m JOIN reviews r ON r.id = m.review_id GROUP BY m.kid_id, r.kid_id;
UPDATE _mig_ra SET session_id = (SELECT m.kid_id FROM _mig_move m WHERE m.review_id = _mig_ra.review_id)
WHERE review_id IN (SELECT review_id FROM _mig_move);

-- 5. reviews → answers (gleiche id). Foto-Tests: given = gelesener Text (lesbar), aus tests.results.
INSERT OR IGNORE INTO answers (id, student_id, vocab_id, session_id, at, format, given, result)
SELECT CAST(r.id AS TEXT), r.kid_id, r.vocab_id, a.session_id, r.reviewed_at,
       CASE r.style WHEN 'photo' THEN 'handwritten' WHEN 'mc' THEN 'mc' WHEN 'oral' THEN 'oral' WHEN 'written' THEN 'written' END,
       CASE WHEN r.mode = 'test' THEN (
         SELECT CASE WHEN json_extract(res.value, '$.legible') THEN json_extract(res.value, '$.read') END
         FROM tests t, json_each(t.items) it, json_each(t.results) res
         WHERE t.id = a.session_id AND json_valid(t.results) AND json_extract(it.value, '$.vocab_id') = r.vocab_id
           AND json_extract(res.value, '$.n') = json_extract(it.value, '$.n') LIMIT 1) END,
       CASE WHEN r.grade = 'again' THEN 'wrong' WHEN r.style = 'mc' OR r.grade = 'good' THEN 'correct' ELSE 'almost' END
FROM reviews r JOIN _mig_ra a ON a.review_id = r.id ORDER BY r.reviewed_at, r.id;

-- Gelesene, noch nicht beendete Foto-Tests: die Lesung als Antworten der offenen Session
-- (zählen erst mit „Fertig“, siehe View learning_answers).
INSERT INTO answers (id, student_id, vocab_id, session_id, at, format, given, result)
SELECT 'test-' || t.id || '-' || json_extract(it.value, '$.n'), t.kid_id, json_extract(it.value, '$.vocab_id'), t.id, t.created_at, 'handwritten',
       CASE WHEN json_extract(res.value, '$.legible') THEN json_extract(res.value, '$.read') END,
       CASE json_extract(res.value, '$.grade') WHEN 'good' THEN 'correct' WHEN 'hard' THEN 'almost' ELSE 'wrong' END
FROM tests t JOIN sessions s ON s.id = t.id, json_each(t.items) it, json_each(t.results) res
WHERE t.finished_at IS NULL AND t.results IS NOT NULL AND json_valid(t.results) AND json_valid(t.items)
  AND json_extract(res.value, '$.n') = json_extract(it.value, '$.n')
  AND json_extract(it.value, '$.vocab_id') IN (SELECT id FROM vocab);

-- 6. Trainings-Tests (exam_practice) → sessions + session_words + answers (format typed).
INSERT OR IGNORE INTO sessions (id, student_id, kind, lang, exam_id, started_at, finished_at)
SELECT p.id, p.kid_id, 'exam_training_test',
       (SELECT l.foreign_lang FROM vocab v JOIN lists l ON l.id = v.list_id WHERE v.id = json_extract(p.results, '$[0].vocabId')),
       p.exam_id, p.created_at, p.created_at
FROM exam_practice p WHERE p.kid_id IN (SELECT id FROM students) AND p.exam_id IN (SELECT id FROM exams);
INSERT OR IGNORE INTO session_words (session_id, position, vocab_id)
SELECT p.id, CAST(x.key AS INTEGER) + 1, json_extract(x.value, '$.vocabId')
FROM exam_practice p JOIN sessions s ON s.id = p.id, json_each(p.results) x
WHERE json_valid(p.results) AND json_extract(x.value, '$.vocabId') IN (SELECT id FROM vocab);
INSERT INTO answers (id, student_id, vocab_id, session_id, at, format, given, result)
SELECT 'training-' || p.id || '-' || x.key, p.kid_id, json_extract(x.value, '$.vocabId'), p.id, p.created_at, 'typed',
       NULLIF(json_extract(x.value, '$.given'), ''),
       CASE json_extract(x.value, '$.verdict') WHEN 'exact' THEN 'correct' WHEN 'close' THEN 'almost' ELSE 'wrong' END
FROM exam_practice p JOIN sessions s ON s.id = p.id, json_each(p.results) x
WHERE json_valid(p.results) AND json_extract(x.value, '$.vocabId') IN (SELECT id FROM vocab)
ORDER BY p.created_at, CAST(x.key AS INTEGER);

-- 7. Wörter der Runden ohne gespeicherte Wortliste (rounds, Altdaten): die beantworteten
-- Wörter in der Reihenfolge ihrer ersten Antwort.
INSERT OR IGNORE INTO session_words (session_id, position, vocab_id)
SELECT session_id, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY first_at, vocab_id), vocab_id
FROM (SELECT a.session_id, a.vocab_id, MIN(a.at) AS first_at FROM answers a
      WHERE NOT EXISTS (SELECT 1 FROM session_words w WHERE w.session_id = a.session_id)
      GROUP BY a.session_id, a.vocab_id);

-- Übungswörter: Wörter einer Runde, deren alte Antworten dort alle nicht zählten (siehe a).
UPDATE session_words SET practice = 1
WHERE intro = 0 AND EXISTS (SELECT 1 FROM _mig_ra m WHERE m.session_id = session_words.session_id AND m.vocab_id = session_words.vocab_id)
  AND NOT EXISTS (SELECT 1 FROM _mig_ra m WHERE m.session_id = session_words.session_id AND m.vocab_id = session_words.vocab_id AND m.counts = 1)
  AND session_id NOT IN (SELECT id FROM sessions WHERE kind = 'practice');

-- 8. Verbformen.
INSERT OR IGNORE INTO conj_answers (id, student_id, vocab_id, tense, row, at, result, mode)
SELECT c.id, c.kid_id, c.vocab_id,
       substr(c.key, 6, instr(substr(c.key, 6), ':') - 1), substr(substr(c.key, 6), instr(substr(c.key, 6), ':') + 1),
       c.reviewed_at, CASE WHEN c.grade = 'again' THEN 'wrong' ELSE 'correct' END, CASE WHEN c.mode = 'extra' THEN 'extra' ELSE 'learn' END
FROM conj_reviews c
WHERE c.key LIKE 'conj:%:%' AND c.kid_id IN (SELECT id FROM students)
  AND EXISTS (SELECT 1 FROM verb_forms f WHERE f.vocab_id = c.vocab_id
              AND f.tense = substr(c.key, 6, instr(substr(c.key, 6), ':') - 1)
              AND f.row = substr(substr(c.key, 6), instr(substr(c.key, 6), ':') + 1));

-- ───────────────────────────── day_tasks ─────────────────────────────
-- Das Tagesprotokoll: die Pflichtaufgaben eines Tages, eine Zeile pro Kind ×
-- Tag × Sprache × Aufgabenart (eingefroren, sobald der Tag abgeschlossen ist:
-- Nachtlauf um 03:00). Ob eine Aufgabe erledigt ist, wird aus den gezählten
-- Runden des Tages berechnet (sessions/answers), nicht gespeichert.
CREATE TABLE IF NOT EXISTS day_tasks (
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  lang TEXT NOT NULL,
  task_type TEXT NOT NULL CHECK (task_type IN ('mc', 'written', 'oral')),
  PRIMARY KEY (student_id, date, lang, task_type)
);
INSERT OR IGNORE INTO day_tasks (student_id, date, lang, task_type)
SELECT d.kid_id, d.date, substr(k.value, 1, instr(k.value, ':') - 1), substr(k.value, instr(k.value, ':') + 1)
FROM day_records d, json_each(d.required) k
WHERE json_valid(d.required) AND instr(k.value, ':') > 0
  AND substr(k.value, instr(k.value, ':') + 1) IN ('mc', 'written', 'oral') AND d.kid_id IN (SELECT id FROM students);

-- ───────────────────────────── audit_changes ─────────────────────────────
-- Details einer Elternänderung: pro Feld der alte und der neue Wert (Text).
-- Bei Anlegen/Löschen nur new_value (bzw. die Angaben zum Objekt).
CREATE TABLE IF NOT EXISTS audit_changes (
  audit_id TEXT NOT NULL REFERENCES audit_log(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  PRIMARY KEY (audit_id, field)
);
INSERT OR IGNORE INTO audit_changes (audit_id, field, old_value, new_value)
SELECT a.id, s.key,
       CASE WHEN a.action LIKE 'update_%' AND s.type = 'array' AND json_array_length(s.value) = 2 THEN
         (SELECT CASE WHEN o.type IN ('array', 'object') THEN o.value ELSE CAST(o.value AS TEXT) END FROM json_each(s.value) o WHERE o.key = 0) END,
       CASE WHEN a.action LIKE 'update_%' AND s.type = 'array' AND json_array_length(s.value) = 2 THEN
              (SELECT CASE WHEN o.type IN ('array', 'object') THEN o.value ELSE CAST(o.value AS TEXT) END FROM json_each(s.value) o WHERE o.key = 1)
            WHEN s.type = 'array' THEN
              (SELECT group_concat(CASE WHEN e.type = 'object' THEN (SELECT group_concat(p.key || ': ' || COALESCE(CAST(p.value AS TEXT), '–'), ', ') FROM json_each(e.value) p)
                                        ELSE CAST(e.value AS TEXT) END, ' | ') FROM json_each(s.value) e)
            WHEN s.type = 'object' THEN
              (SELECT group_concat(p.key || ': ' || COALESCE(CAST(p.value AS TEXT), '–'), ', ') FROM json_each(s.value) p)
            ELSE CAST(s.value AS TEXT) END
FROM audit_log a, json_each(a.summary) s
WHERE a.summary IS NOT NULL AND json_valid(a.summary) AND json_type(a.summary) = 'object';
ALTER TABLE audit_log DROP COLUMN summary;
CREATE INDEX IF NOT EXISTS audit_log_student ON audit_log(student_id, at) WHERE student_id IS NOT NULL;

-- ───────────────────────────── problem_reports ─────────────────────────────
-- Der Kartenkontext einer Meldung (nur mit Einwilligung) als Spalten.
ALTER TABLE problem_reports RENAME COLUMN kid_id TO student_id;
ALTER TABLE problem_reports ADD COLUMN vocab_id TEXT REFERENCES vocab(id) ON DELETE SET NULL;
ALTER TABLE problem_reports ADD COLUMN session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
ALTER TABLE problem_reports ADD COLUMN answer_id TEXT REFERENCES answers(id) ON DELETE SET NULL;
ALTER TABLE problem_reports ADD COLUMN phase TEXT;
ALTER TABLE problem_reports ADD COLUMN direction TEXT;
ALTER TABLE problem_reports ADD COLUMN format TEXT;
ALTER TABLE problem_reports ADD COLUMN mode TEXT;
ALTER TABLE problem_reports ADD COLUMN prompt TEXT;
ALTER TABLE problem_reports ADD COLUMN expected TEXT;
ALTER TABLE problem_reports ADD COLUMN given TEXT;
ALTER TABLE problem_reports ADD COLUMN grade TEXT;
ALTER TABLE problem_reports ADD COLUMN auto_grade TEXT;
ALTER TABLE problem_reports ADD COLUMN pronunciation_score INTEGER;
ALTER TABLE problem_reports ADD COLUMN server_voices INTEGER;
ALTER TABLE problem_reports ADD COLUMN url TEXT;
ALTER TABLE problem_reports ADD COLUMN app_version TEXT;
ALTER TABLE problem_reports ADD COLUMN user_agent TEXT;
ALTER TABLE problem_reports ADD COLUMN context_at INTEGER;
UPDATE problem_reports SET
  vocab_id = (SELECT v.id FROM vocab v WHERE v.id = json_extract(context_json, '$.vocabId')),
  phase = json_extract(context_json, '$.phase'),
  direction = json_extract(context_json, '$.direction'),
  format = json_extract(context_json, '$.style'),
  mode = json_extract(context_json, '$.mode'),
  prompt = json_extract(context_json, '$.prompt'),
  expected = json_extract(context_json, '$.answer'),
  given = json_extract(context_json, '$.answerGiven'),
  grade = json_extract(context_json, '$.grade'),
  auto_grade = json_extract(context_json, '$.autoGrade'),
  pronunciation_score = json_extract(context_json, '$.pronunciation.score'),
  server_voices = json_extract(context_json, '$.serverVoices'),
  url = json_extract(context_json, '$.pageUrl'),
  app_version = json_extract(context_json, '$.appBuild'),
  user_agent = json_extract(context_json, '$.userAgent'),
  context_at = json_extract(context_json, '$.at')
WHERE context_json IS NOT NULL AND json_valid(context_json);
-- Die Vorlese-Clips der Karte zum Zeitpunkt der Meldung.
CREATE TABLE IF NOT EXISTS problem_report_clips (
  report_id TEXT NOT NULL REFERENCES problem_reports(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  side TEXT,
  text TEXT,
  lang TEXT,
  url TEXT,
  stored TEXT,
  voice TEXT,
  engine TEXT,
  PRIMARY KEY (report_id, position)
);
INSERT OR IGNORE INTO problem_report_clips (report_id, position, side, text, lang, url, stored, voice, engine)
SELECT r.id, CAST(c.key AS INTEGER), json_extract(c.value, '$.side'), json_extract(c.value, '$.text'), json_extract(c.value, '$.lang'),
       json_extract(c.value, '$.url'), json_extract(c.value, '$.stored'), json_extract(c.value, '$.voice'), json_extract(c.value, '$.engine')
FROM problem_reports r, json_each(r.context_json, '$.clips') c
WHERE r.context_json IS NOT NULL AND json_valid(r.context_json) AND json_type(r.context_json, '$.clips') = 'array' AND c.type = 'object';
-- Schwach ausgesprochene Wörter (Aussprachebewertung).
CREATE TABLE IF NOT EXISTS problem_report_weak_words (
  report_id TEXT NOT NULL REFERENCES problem_reports(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  word TEXT NOT NULL,
  PRIMARY KEY (report_id, position)
);
INSERT OR IGNORE INTO problem_report_weak_words (report_id, position, word)
SELECT r.id, CAST(w.key AS INTEGER), w.value
FROM problem_reports r, json_each(r.context_json, '$.pronunciation.weakWords') w
WHERE r.context_json IS NOT NULL AND json_valid(r.context_json) AND json_type(r.context_json, '$.pronunciation.weakWords') = 'array' AND w.type = 'text';
ALTER TABLE problem_reports DROP COLUMN context_json;
CREATE INDEX IF NOT EXISTS problem_reports_vocab ON problem_reports(vocab_id) WHERE vocab_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS problem_reports_session ON problem_reports(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS problem_reports_answer ON problem_reports(answer_id) WHERE answer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS problem_reports_student ON problem_reports(student_id) WHERE student_id IS NOT NULL;

-- ───────────────────────────── tts_failures ─────────────────────────────
-- Neu aufgebaut mit Fremdschlüsseln (ON DELETE SET NULL: der Eintrag überdauert Wort und Option).
CREATE TABLE IF NOT EXISTS tts_failures_new (
  id TEXT PRIMARY KEY,
  lang TEXT NOT NULL,
  spoken TEXT NOT NULL,
  text TEXT NOT NULL,
  cache_key TEXT,
  source TEXT NOT NULL CHECK (source IN ('queue', 'endpoint', 'client')),
  error TEXT,
  status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 1,
  student_id TEXT REFERENCES students(id) ON DELETE SET NULL,
  list_id TEXT REFERENCES lists(id) ON DELETE SET NULL,
  vocab_id TEXT REFERENCES vocab(id) ON DELETE SET NULL,
  distractor_id TEXT REFERENCES distractors(id) ON DELETE SET NULL,
  side TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE (lang, spoken)
);
INSERT OR IGNORE INTO tts_failures_new (id, lang, spoken, text, cache_key, source, error, status, attempts, student_id, list_id, vocab_id,
  distractor_id, side, count, first_at, last_at, resolved_at)
SELECT id, lang, spoken, text, cache_key, source, error, status, attempts,
  (SELECT s.id FROM students s WHERE s.id = f.kid_id), (SELECT l.id FROM lists l WHERE l.id = f.list_id),
  (SELECT v.id FROM vocab v WHERE v.id = f.vocab_id), (SELECT d.id FROM distractors d WHERE d.id = f.distractor_id),
  side, count, first_at, last_at, resolved_at
FROM tts_failures f;
DROP TABLE tts_failures;
ALTER TABLE tts_failures_new RENAME TO tts_failures;
CREATE INDEX IF NOT EXISTS tts_failures_open ON tts_failures(resolved_at, last_at);
CREATE INDEX IF NOT EXISTS tts_failures_vocab ON tts_failures(vocab_id) WHERE vocab_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tts_failures_distractor ON tts_failures(distractor_id) WHERE distractor_id IS NOT NULL;

-- ───────────────────────────── audio_clips ─────────────────────────────
-- Ein vorhandener Vorlese-Clip im Bucket (R2): für eine Seite eines Worts
-- (side foreign | native) oder eine MC-Option (side option). voice: Stimme mit
-- Tempo und SSML-Version (speech.ts#clipVoiceId); spoken: der tatsächlich
-- synthetisierte Text. Geschrieben vom Queue-Consumer nach dem R2-put bzw.
-- dem Abgleich mit einem vorhandenen R2-Objekt; die Wiedergabe liest r2_key.
CREATE TABLE IF NOT EXISTS audio_clips (
  id TEXT PRIMARY KEY,
  vocab_id TEXT REFERENCES vocab(id) ON DELETE CASCADE,
  distractor_id TEXT REFERENCES distractors(id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('foreign', 'native', 'option')),
  voice TEXT NOT NULL,
  spoken TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK ((vocab_id IS NULL) <> (distractor_id IS NULL)),
  CHECK ((side = 'option') = (distractor_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS audio_clips_word ON audio_clips(vocab_id, side, voice) WHERE vocab_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS audio_clips_option ON audio_clips(distractor_id, voice) WHERE distractor_id IS NOT NULL;

-- ───────────────────────────── weg mit dem Alten ─────────────────────────────
DROP TABLE IF EXISTS reviews;
DROP TABLE IF EXISTS conj_reviews;
DROP TABLE IF EXISTS card_state;
DROP TABLE IF EXISTS task_rounds;
DROP TABLE IF EXISTS rounds;
DROP TABLE IF EXISTS tests;
DROP TABLE IF EXISTS exam_practice;
DROP TABLE IF EXISTS daily_plans;
DROP TABLE IF EXISTS day_records;
DROP TABLE IF EXISTS _mig_win;
DROP TABLE IF EXISTS _mig_ra;
DROP TABLE IF EXISTS _mig_legacy;
DROP TABLE IF EXISTS _mig_move;

-- ───────────────────────────── Sichten und Punkte ─────────────────────────────
-- Die Antworten des Übens (ohne Trainings-Tests, die für nichts zählen, und ohne
-- die Lesung eines noch nicht beendeten Foto-Tests). counts = 1: die Antwort
-- bewegt die Wiederholungsplanung – die erste Antwort eines Worts in seiner
-- Runde, nicht in Übungsrunden und nicht für Übungswörter der Runde; spätere
-- („Zum Schluss nochmal“) zählen nur als „gesehen“.
CREATE VIEW IF NOT EXISTS learning_answers AS
SELECT a.rowid AS seq, a.id, a.student_id, a.vocab_id, a.session_id, a.at, a.format, a.given, a.distractor_id, a.result, s.kind,
       CASE WHEN s.kind = 'practice'
              OR EXISTS (SELECT 1 FROM session_words w WHERE w.session_id = a.session_id AND w.vocab_id = a.vocab_id AND w.practice = 1)
              OR EXISTS (SELECT 1 FROM answers b WHERE b.session_id = a.session_id AND b.vocab_id = a.vocab_id
                         AND (b.at < a.at OR (b.at = a.at AND b.rowid < a.rowid)))
            THEN 0 ELSE 1 END AS counts
FROM answers a JOIN sessions s ON s.id = a.session_id
WHERE s.kind <> 'exam_training_test' AND (s.kind <> 'daily_written' OR s.finished_at IS NOT NULL);

-- Punkte je Antwort (wie 0021): selbst kontrolliert (written, unbekannt) 2,
-- sonst richtig 10, MC richtig / fast richtig 5, falsch 2. Nicht für
-- Trainings-Tests; Foto-Test-Antworten erst mit „Fertig“ (Trigger unten).
-- points_ledger.ref: 'review' → answers.id, 'round'/'perfect_round'/'test'/'perfect_test' → sessions.id.
CREATE TRIGGER IF NOT EXISTS answers_points AFTER INSERT ON answers
WHEN (SELECT kind FROM sessions WHERE id = NEW.session_id) NOT IN ('exam_training_test', 'daily_written')
BEGIN
  INSERT OR IGNORE INTO points_ledger (student_id, kind, ref, points, created_at)
  VALUES (NEW.student_id, 'review', NEW.id,
          CASE WHEN NEW.format IS NULL OR NEW.format = 'written' THEN 2
               WHEN NEW.result = 'correct' AND NEW.format <> 'mc' THEN 10
               WHEN NEW.result <> 'wrong' THEN 5 ELSE 2 END, NEW.at);
END;

CREATE TRIGGER IF NOT EXISTS written_test_points AFTER UPDATE OF finished_at ON sessions
WHEN NEW.kind = 'daily_written' AND OLD.finished_at IS NULL AND NEW.finished_at IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO points_ledger (student_id, kind, ref, points, created_at)
  SELECT a.student_id, 'review', a.id,
         CASE WHEN a.result = 'correct' THEN 10 WHEN a.result = 'almost' THEN 5 ELSE 2 END, NEW.finished_at
  FROM answers a WHERE a.session_id = NEW.id;
  INSERT OR IGNORE INTO points_ledger (student_id, kind, ref, points, created_at)
  VALUES (NEW.student_id, 'test', NEW.id, 30, NEW.finished_at);
  INSERT OR IGNORE INTO points_ledger (student_id, kind, ref, points, created_at)
  SELECT NEW.student_id, 'perfect_test', NEW.id, 50, NEW.finished_at
  WHERE (SELECT COUNT(*) FROM session_words w WHERE w.session_id = NEW.id) > 0
    AND NOT EXISTS (SELECT 1 FROM answers a WHERE a.session_id = NEW.id AND a.result = 'wrong')
    AND (SELECT COUNT(*) FROM answers a WHERE a.session_id = NEW.id) >= (SELECT COUNT(*) FROM session_words w WHERE w.session_id = NEW.id);
END;
