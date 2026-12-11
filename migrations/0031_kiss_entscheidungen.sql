-- KISS-Entscheidungen (Levin, Dezember 2026): vier Features fallen weg.
--
-- 1. Punkte, Level, Tages- und Wochenziele: points_ledger mit seinen
--    Triggern, students.daily_goal und students.weekly_goal. Serie und
--    Abzeichen bleiben (student_achievements).
-- 2. Konjugation: verb_forms, conj_answers, vocab_queue_verb_forms.
-- 3. Klassen nur noch aus Zitadel (read-only): manuell angelegte Klassen
--    (idp_project_id IS NULL), Klassen-Einladungslinks, family_invites
--    (E-Mail-Einladungen), die Rollen admin/member und classes.school.
-- 4. Problemmeldungen nur noch Freitext + Kartenkontext: Sprachnotiz
--    (audio_key), Transkript, Zusammenfassung, Kategorievorschlag,
--    Nachstell-Hinweis, problem_report_clips, problem_report_weak_words.
--
-- Kein Tabellen-Neubau (ein DROP TABLE löst in D1 ON DELETE CASCADE der
-- verweisenden Tabellen aus): gedroppt werden nur Tabellen, auf die nichts
-- (mehr) zeigt, und Spalten ohne Index, Fremdschlüssel oder Tabellen-CHECK.
-- Deshalb bleiben invite_links.kind (immer 'family') und invite_links.class_id
-- (immer NULL) stehen: beide stecken im Tabellen-CHECK, class_id ist dazu ein
-- Fremdschlüssel. Ebenso classes.created_by (Fremdschlüssel, immer NULL).

-- 1. Punkte, Level, Ziele
DROP TRIGGER IF EXISTS answers_points;
DROP TRIGGER IF EXISTS written_test_points;
DROP TABLE IF EXISTS points_ledger;
ALTER TABLE students DROP COLUMN daily_goal;
ALTER TABLE students DROP COLUMN weekly_goal;

-- 2. Konjugation (conj_answers zeigt auf verb_forms: zuerst)
DROP TABLE IF EXISTS conj_answers;
DROP TABLE IF EXISTS vocab_queue_verb_forms;
DROP TABLE IF EXISTS verb_forms;

-- 3. Klassen nur aus Zitadel. Listen und Tests einer manuellen Klasse gehen
-- an die Familie zurück, die sie angelegt hat (kein CASCADE auf Wörter und
-- Antworten); danach fällt die Klasse mit ihren Mitgliedschaften und
-- Einladungslinks weg.
UPDATE lists SET class_id = NULL WHERE class_id IN (SELECT id FROM classes WHERE idp_project_id IS NULL);
UPDATE exams SET class_id = NULL WHERE class_id IN (SELECT id FROM classes WHERE idp_project_id IS NULL);
DELETE FROM classes WHERE idp_project_id IS NULL;
DELETE FROM invite_links WHERE kind = 'class';
DROP TABLE IF EXISTS family_invites;
ALTER TABLE classes DROP COLUMN school;
ALTER TABLE class_members DROP COLUMN role;
ALTER TABLE user_class_grants DROP COLUMN role;

-- 4. Problemmeldungen
DROP TABLE IF EXISTS problem_report_clips;
DROP TABLE IF EXISTS problem_report_weak_words;
ALTER TABLE problem_reports DROP COLUMN transcript;
ALTER TABLE problem_reports DROP COLUMN summary;
ALTER TABLE problem_reports DROP COLUMN suggested_category;
ALTER TABLE problem_reports DROP COLUMN repro_hint;
ALTER TABLE problem_reports DROP COLUMN audio_key;
