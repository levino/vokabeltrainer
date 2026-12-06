-- Verbformen üben ("Konjugation", experimentell; Plan: docs/plans/konjugation.md).
-- Rein additiv: nur neue Tabellen, keine bestehenden Daten werden angefasst.
--
-- Ein Verb ist eine normale Vokabel (vocab: "être" – "sein"); seine Formen
-- hängen hier dran. Der Lernstand pro Form liegt in card_state mit
-- direction = 'conj:<tense>:<row>' (z. B. 'conj:present:1p'); Vokabelkarten
-- (to_native/to_foreign) bleiben unberührt. Abfragen über Vokabelkarten
-- filtern mit direction NOT LIKE 'conj:%'.
CREATE TABLE verb_forms (
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  -- present | past | passe_compose | futur_proche | present_progressive | …
  tense TEXT NOT NULL,
  -- Zeilenschlüssel: 1s 2s 3s 1p 2p 3p, oder frei: neg_3s, q_3s, …
  row TEXT NOT NULL,
  position INTEGER NOT NULL,
  -- Was das Kind schreibt, vollständig mit Pronomen: "j'ai", "nous avons",
  -- "he has got / he's got" ('/' mit Leerzeichen = gleichwertige Alternativen)
  text TEXT NOT NULL,
  -- Anzeige der Aufgabe für eine Einzelform ("nous", "he/she/it")
  cue TEXT NOT NULL,
  -- photo (vom Foto abgeschrieben) | parent (von Eltern getippt) | ai (von der KI ergänzt)
  source TEXT NOT NULL,
  -- Von Eltern bestätigt; nur bestätigte Formen sehen die Kinder
  verified_at INTEGER,
  notes TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (vocab_id, tense, row)
);
CREATE INDEX verb_forms_vocab ON verb_forms(vocab_id, tense, position);

-- Antwortprotokoll der Verbformen. Bewusst getrennt von reviews, solange die
-- Funktion experimentell ist: keine Punkte (Trigger reviews_points), kein
-- Tagesziel, keine Serie, keine Abzeichen.
--   mode: learn (fällig/neu) | extra (in einer Tabelle mitgeschrieben, nicht fällig)
CREATE TABLE conj_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kid_id TEXT NOT NULL REFERENCES kids(id) ON DELETE CASCADE,
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  -- 'conj:<tense>:<row>'
  key TEXT NOT NULL,
  grade TEXT NOT NULL,
  mode TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL
);
CREATE INDEX conj_reviews_kid ON conj_reviews(kid_id, reviewed_at);
