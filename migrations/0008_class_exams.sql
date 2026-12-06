-- Vokabeltests of a class ("Klassenarbeit am Freitag" for everybody), in the
-- owner model of 0007_classes.sql: class_id NULL = the family's own test for
-- one kid (kid_id); otherwise the class's test, visible to all its families
-- and asked of every kid in the class (kid_id NULL). Readiness and results
-- are computed per kid from that kid's own answers and are never shared.
ALTER TABLE exams ADD COLUMN class_id TEXT REFERENCES classes(id) ON DELETE CASCADE;
CREATE INDEX exams_class ON exams(class_id, date);
