# Plan: Konjugation üben (Englisch und Französisch)

Stand: 6. Dezember 2026 · Status: Phase 1 als **experimentelles MVP** umgesetzt
(siehe „Entscheidungen (vorläufig)“ und „Umsetzung Phase 1 (MVP)“ am Ende).
Levin probiert es aus und gibt Feedback.

## 1. Ziel

Die Kinder (Klasse 5, Waldorfschule) sollen nicht nur Vokabeln üben, sondern
auch Verbformen: „nous sommes“, „il a“, „she has got“, „he watches“. Die Eltern
tragen die Verben und Zeiten wie bisher per MCP ein, meistens aus einem Foto
des Schulbuchs oder Arbeitsblatts. Die Kinder üben in der Web-App, und das
Üben fügt sich in den Alltag ein, den es schon gibt: „Heute zu tun“, Runden mit
10 Aufgaben und höchstens 6 Minuten, FSRS, Vokabeltests und Klassenlisten.

Standardmodus ist **auf Papier schreiben, aufdecken, selbst bewerten**, genau
wie beim schriftlichen Vokabelüben. Tippen auf dem Handy ist an der Schule
nicht gern gesehen und bleibt deshalb höchstens eine Option für später.

## 2. Was es heute schon gibt (worauf der Plan aufbaut)

| Baustein | Ort | Bedeutung für Konjugation |
|---|---|---|
| `vocab` (Wort in einer Liste) | `migrations/0001_init.sql`, `src/lib/db.ts` | Ein Verb wie „être – sein“ ist schon heute eine Vokabel. |
| `card_state` / `reviews` mit Schlüssel `(kid_id, vocab_id, direction)` | `0001_init.sql` | FSRS-Zustand und Antwortprotokoll pro Karte. `direction` ist eine TEXT-Spalte ohne CHECK-Bedingung. |
| Runden: `fillPackage`, `roundCap`, `ROUND_TIME_MS` (10 Aufgaben, 6 min, ein Fehler kommt höchstens einmal zurück) | `src/lib/packages.ts` (Commit d1fcc15) | Gilt unverändert auch für Verbrunden. |
| „Heute zu tun“: pro Sprache ein Eintrag mündlich und einer schriftlich, abgehakt über `rounds.lang` + `rounds.style` (`doneKey`) | `src/lib/plan.ts`, `db.ts` (`kidTodos`, `roundsToday`) | Bekommt einen zusätzlichen Eintrag „Verben“. |
| Mode `extra`: beantwortet, verschiebt den Plan aber kaum | `recordReview` in `db.ts` | Passt für Formen, die in einer Tabelle mitgeübt werden, aber noch nicht fällig sind (siehe 4.3). |
| Vokabeltests (`exams`, `exam_vocab` mit `direction`), verdichtete Abstände vor dem Termin (`examDueAt`), Bereitschaft (`examReadiness`, gruppiert nach `vocabId`) | `src/lib/exam.ts`, `0006_exams.sql`, `0008_class_exams.sql` | Lassen sich auf Verbformen erweitern. |
| Fototest: Das Kind schreibt auf Papier und fotografiert das Blatt, Claude liest die Handschrift, `judgeAnswer` bewertet | `src/lib/transcribe.ts`, `src/lib/match.ts`, Tabelle `tests` | Taugt für eine ganze Konjugationstabelle, aber nur mit **strengem** Vergleich (siehe 7.3). |
| Mündlich: Azure-Spracherkennung und -Aussprachebewertung | `src/lib/speech.ts`, `src/scripts/learn.ts` | Laut sagen „nous sommes“ ist eine Option für Phase 3. |
| Klassen-Besitzmodell (`lists.class_id`) | `0007_classes.sql` | Verbformen hängen an der Vokabel und damit an der Liste, also werden sie automatisch mit der Klasse geteilt. |
| MCP-Werkzeuge (`add_vocab`, `create_exam`, …) mit der Regel „Nichts erfinden“ | `src/lib/mcp/tools.ts` | Bekommt neue Werkzeuge für Formen. |

## 3. Was in Klasse 5 dran ist

Eine Waldorfschule folgt keinem staatlichen Kerncurriculum. Beide
Fremdsprachen beginnen dort schon in Klasse 1, zuerst mündlich über Lieder,
Gedichte und Spiele. Schreiben, Lesen und bewusste Grammatik kommen etwa ab
Klasse 4 und 5 dazu (vgl. Kiersch/Dahl/Lutzker, *Fremdsprachen in der
Waldorfschule*; Lehrplanübersicht der Freien Waldorfschule am Kräherwald,
https://fkws.de/wp-content/uploads/2024/10/Lehrplan_Uebersicht_2024_Tabelle_www.pdf).
**Was wirklich drankommt, steht im Material der Lehrkraft.** Das bringen die
Eltern per Foto mit. Staatliche Pläne dienen hier nur als Orientierung:

**Französisch** (Niedersachsen: Kerncurriculum Gymnasium Französisch,
Schuljahrgänge 6–10, 2017,
https://www.caeci.de/files/seiten/franzoesisch/Kerncurriculum%20Sek%20I%202017.pdf,
Weiterentwicklung als Landtags-Drucksache 19/7370, 2025,
https://www.landtag-niedersachsen.de/Drucksachen/Drucksachen_19_07500/07001-07500/19-07370.pdf;
Bayern LehrplanPLUS Französisch 5, https://www.lehrplanplus.bayern.de/fachlehrplan/gymnasium/5/franzoesisch).
Ich habe dort keine Verbliste nachgeprüft, aber jedes Anfangslehrwerk bringt
diese Formen zuerst:
- Präsens von **être, avoir, aller, faire**
- Präsens der **regelmäßigen Verben auf -er** (parler, aimer, habiter, jouer …),
  dazu die Rechtschreibbesonderheiten (manger → nous mangeons, commencer →
  nous commençons, préférer, acheter, appeler)
- danach je nach Lehrwerk: prendre, venir, pouvoir, vouloir, les verbes en
  -ir/-re, später das futur composé (aller + Infinitiv) und das passé composé

**Englisch** (Bayern LehrplanPLUS Englisch 5,
https://www.lehrplanplus.bayern.de/fachlehrplan/gymnasium/5/englisch; NI KC
Englisch Sek I als Referenz):
- **to be** (am/is/are), **have got / has got**, auch verneint und als Frage
- **simple present** mit der 3. Person **-s** einschließlich Schreibung
  (watches, tries, goes), Verneinung mit don't/doesn't, Fragen mit do/does
- present progressive
- **simple past** (regelmäßig -ed, unregelmäßige Verben als Stammformen
  go – went – gone), je nach Lehrwerk Ende Klasse 5 oder in Klasse 6

Folge für das Design: Im Französischen ist das Paradigma mit sechs Personen
die natürliche Einheit. Im Englischen ist eine volle Sechsertabelle meist
langweilig („I play, you play, we play …“), dort zählen einzelne kritische
Formen (3. Person, to be, have got), Verneinung und Frage. Das Datenmodell
muss also **Tabellen mit beliebig vielen Zeilen** abbilden und darf keine
sechs Zeilen erzwingen.

## 4. Was ist eine Karte?

### 4.1 Optionen

| | A: eine Karte pro Verb × Zeit (ganze Tabelle) | B: eine Karte pro Form (Verb × Zeit × Person) |
|---|---|---|
| Aufgabe | „Konjugiere *être* im Präsens“, das Kind schreibt die Tabelle | „nous · être · Präsens“, das Kind schreibt eine Form |
| Passt zur Schule | sehr gut, Tests fragen oft ganze Tabellen ab | gut, Lückentexte fragen einzelne Formen ab |
| FSRS | grob: eine falsche Zeile wertet die ganze Tabelle als falsch, und 5 sichere Formen werden mit der einen schwachen ständig wiederholt | genau: nur „vous faites“ kommt öfter |
| Aufwand pro Aufgabe | 1–2 min Schreiben, damit sprengt eine Tabelle das 10-Aufgaben/6-min-Format | ca. 15 s, passt genau zum Rundenformat |
| Selbstbewertung | richtig/falsch für 6 Zeilen auf einmal, unehrlich oder frustrierend | einfach, wie bei Vokabeln |
| Neue Verben | gut, das Muster wird als Ganzes gelernt | schlecht, sechs einzelne Formen ohne Zusammenhang |

### 4.2 Empfehlung: Plan pro Form, Abfrage als Tabelle oder Einzelform

- **Der FSRS-Zustand gehört zur einzelnen Form** (Verb × Zeit × Person bzw. ×
  Zeile der Tabelle). Nur so merkt sich die App, *welche* Form hakt.
- **Abgefragt wird je nach Lage auf zwei Arten:**
  - **Tabelle schreiben**: wenn das Verb in dieser Zeit neu ist oder wenn
    **mindestens 3 Formen** des Paradigmas fällig sind. Die Kinder lernen das
    Muster, und so fragt auch die Schule ab.
  - **Einzelform**: wenn nur 1–2 Formen fällig sind („vous · faire · Präsens“).
    Das ist kurz und gezielt.
- **Bewertet wird pro Zeile.** Nach dem Aufdecken sieht das Kind die richtige
  Tabelle und tippt die Zeilen an, die **falsch** waren (Standard: alle
  richtig), dann „Fertig“. Das ist ein Tipp mehr als bei Vokabeln, liefert
  aber sechs ehrliche Einzelbewertungen. Bei der Einzelform bleibt es bei
  ❌/✅ wie bisher.

### 4.3 Wie die Bewertung im Plan landet

- Fällige oder neue Zeilen werden als `mode = 'learn'` verbucht, wie bisher.
- Zeilen einer Tabelle, die **nicht fällig** waren und nur mitgeschrieben
  wurden, werden als `mode = 'extra'` verbucht. Das gibt es schon: Ein Fehler
  macht die Form spätestens morgen fällig, ein Richtig ändert nichts. So
  blähen Tabellen keine Abstände auf.

### 4.4 Gewicht in der Runde

Eine Runde ist auf Aufwand begrenzt (`roundCap` = 10, `ROUND_TIME_MS` = 6 min).
Vorschlag: **Eine Tabelle zählt 3 Aufgaben, eine Einzelform 1.** Eine Runde
hat dann z. B. 2 Tabellen und 4 Einzelformen, also etwa 5 Minuten. Die
Zeitgrenze greift ohnehin nach der laufenden Aufgabe. Ein falsch gelöstes
Paradigma kommt nicht noch einmal als ganze Tabelle zurück, sondern nur als
Einzelform der schwächsten falschen Zeile, und auch das nur, wenn Platz ist
(Regel „ein Fehler höchstens einmal“ aus `packages.ts`).

### 4.5 Neue Verben pro Tag

Das bestehende `daily_new_limit` zählt Karten. Eine neue Tabelle hat 6 neue
Karten auf einmal und würde das Limit sofort aufbrauchen. Vorschlag:
**höchstens 2 neue Verb-Zeit-Paare pro Tag**, getrennt vom Wortlimit (als
Konstante in `packages.ts`, keine Einstellung). Für Vokabeltests gilt wie
bisher kein Limit.

## 5. Datenmodell

### 5.1 Optionen

1. **Ganz neue Tabellen** (`verbs`, `verb_forms`, `conj_state`, `conj_reviews`):
   sauber getrennt, aber Gamification-Trigger, Tagesziel, „Heute zu tun“,
   Problemmeldungen, Klassenfreigabe und Tests müssten alle doppelt gebaut
   werden.
2. **Verb = bestehende Vokabel, Formen in einer neuen Tabelle, Plan in
   `card_state`** *(Empfehlung)*. Das Verb „être – sein“ steht ohnehin in der
   Vokabelliste. Seine Formen hängen an dieser Vokabel. Die Formkarten liegen
   im bestehenden `card_state`/`reviews`, und die freie TEXT-Spalte
   `direction` bekommt einen Schlüssel für die Form, z. B.
   `conj:present:1p`. Fremdschlüssel, Löschkaskaden, Punkte-Trigger
   (`reviews_points`), Tagesziel, Klassenfreigabe und Problemmeldungen
   funktionieren so sofort mit.

### 5.2 Migration (Skizze, `migrations/0015_conjugation.sql`)

```sql
-- Verbformen ("Konjugation"). Ein Verb ist eine normale Vokabel
-- (vocab: "être" – "sein"); seine Formen hängen hier dran. Lernstand liegt
-- in card_state/reviews mit direction = 'conj:<tense>:<row>' (z. B.
-- 'conj:present:1p'); Vokabelkarten (to_native/to_foreign) bleiben unberührt.
CREATE TABLE verb_forms (
  vocab_id TEXT NOT NULL REFERENCES vocab(id) ON DELETE CASCADE,
  -- present | past | passe_compose | futur_proche | present_progressive | …
  tense TEXT NOT NULL,
  -- Zeilenschlüssel: 1s 2s 3s 1p 2p 3p, oder frei: neg_3s, q_3s, stem2, stem3
  row TEXT NOT NULL,
  position INTEGER NOT NULL,
  -- Was das Kind schreibt, vollständig mit Pronomen: "j'ai", "nous avons",
  -- "he has got / he's got" ('/' = gleichwertige Alternativen)
  text TEXT NOT NULL,
  -- Anzeige der Aufgabe für eine Einzelform ("nous", "he/she/it"), damit
  -- Elision und Sammelzeilen ("I/you/we/they") nicht im Code stecken
  cue TEXT NOT NULL,
  -- Woher die Form stammt: photo (vom Foto abgeschrieben) | parent (von Eltern
  -- getippt) | ai (von der KI ergänzt) | rule (vom Regelprüfer erzeugt)
  source TEXT NOT NULL,
  -- Von Eltern bestätigt (bei source=ai/rule Pflicht, bevor Kinder sie sehen)
  verified_at INTEGER,
  notes TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (vocab_id, tense, row)
);
CREATE INDEX verb_forms_vocab ON verb_forms(vocab_id, tense, position);

-- Pro Zuweisung: welche Zeiten das Kind übt (JSON-Array, z. B.
-- ["present"]); NULL = Konjugation aus. Neue Zuweisungen: alle Zeiten, zu
-- denen die Liste Formen hat.
ALTER TABLE kid_lists ADD COLUMN conj_tenses TEXT;

-- Runden: Was geübt wurde. 'vocab' (bisher) | 'conj'. "Heute zu tun" hakt
-- über lang × style × kind ab.
ALTER TABLE rounds ADD COLUMN kind TEXT NOT NULL DEFAULT 'vocab';
```

`exam_vocab` braucht keine neue Spalte: Eine Zeile mit
`direction = 'conj:present'` (ohne Personenteil) bedeutet „alle Formen dieses
Verbs im Präsens“. Die Migration fasst keine bestehenden Daten an (nur neue
Tabelle und neue Spalten mit Default). Laut CLAUDE.md reicht deshalb ein
kurzer Lauf gegen ein Prod-Backup.

### 5.3 Folgen für den bestehenden Code

- `Direction` (`'to_native' | 'to_foreign'`) bleibt für Vokabeln. Dazu kommt
  ein Typ `CardKey = Direction | ConjKey` mit Hilfsfunktionen in einer neuen
  Datei `src/lib/conjugation.ts` (rein, ohne DB, wie `plan.ts` und
  `packages.ts`).
- Abfragen, die heute alle `card_state`-Zeilen einer Vokabel als
  Vokabelkarten verstehen, müssen auf `direction IN ('to_native','to_foreign')`
  bzw. `LIKE 'conj:%'` filtern. Das betrifft `kidLanguages`, `kidProgress`,
  `createTest`, `examItemStates` und die Gamification-Abfragen in
  `src/lib/gamification/store.ts`, die `vocab_id || '|' || direction` zählen.
  Für das Tagesziel zählen Formen ruhig mit, für „Wörter gelernt“-Abzeichen
  eher nicht. Das muss pro Abfrage entschieden werden.
- `buildPackage` bekommt eine Schwester `buildConjPackage` (gleiche Struktur:
  fällig → neu → extra, `fillPackage` mit Gewichten).
- Eine Vokabel mit Formen bleibt **zusätzlich** eine normale Vokabelkarte
  („être“ ↔ „sein“). Beide Lernstände sind unabhängig.

## 6. Woher kommen die Formen?

### 6.1 Empfehlung: Eltern per MCP, mit Prüfung

1. **Aus dem Foto** (Normalfall): Die Lehrbuchseite oder das Arbeitsblatt
   zeigt die Tabelle. Die KI des Elternteils schreibt sie ab, `source = photo`,
   und das gilt sofort als bestätigt, wie bei `add_vocab`.
2. **Ergänzen durch die KI** (z. B. „trag mir noch *jouer* und *regarder* im
   Präsens ein“): erlaubt, aber `source = ai` und **unbestätigt**. Das
   Werkzeug antwortet mit einer Vorschau der Tabelle, und erst ein zweiter
   Aufruf mit `confirm=true` schaltet die Formen für die Kinder frei. Das ist
   dasselbe Muster wie beim Löschen.
3. **Regelprüfer auf dem Server** (`src/lib/conjugation.ts`, rein, mit
   Unit-Tests): für **regelmäßige** Muster
   - französisch -er: Stamm + e/es/e/ons/ez/ent, Elision vor Vokal/h muet,
     -ger → -geons, -cer → -çons
   - englisch 3. Person: -s/-es/-ies, plus have → has
   Weicht eine eingetragene Form von der Regel ab, gibt das Werkzeug eine
   **Warnung** zurück („*nous mangons*? Regel ergibt *nous mangeons*“). Es
   blockiert aber nicht, denn unregelmäßige Verben weichen absichtlich ab.
4. **Kleine fest eingebaute Prüftabelle** für die wichtigsten unregelmäßigen
   Verben (être, avoir, aller, faire; to be, have got). Das sind wenige
   Dutzend Formen, von Hand geschrieben und per Test abgesichert. Damit kann
   der Server KI-Fehler bei genau den Verben erkennen, die in Klasse 5 am
   häufigsten vorkommen.

Fehler, die trotzdem durchrutschen, melden die Kinder über den bestehenden
„Problem melden“-Knopf. Der Kontext bekommt dafür `tense` und `row`.

### 6.2 Fertige Verbdatenbank? Erst einmal nicht.

- **Wiktionary/Wikidata**: Konjugationstabellen unter CC BY-SA, also mit
  Namensnennung und Share-Alike. Die Daten in D1 wären Bearbeitungen und
  müssten unter gleicher Lizenz stehen. Machbar, aber mit Aufwand.
- **Verbiste** (GPL), **Lefff** (LGPL-LR), **mlconjug3** (MIT, aber
  ML-basiert, also nicht fehlerfrei): Lizenz oder Qualität passen nicht ohne
  Weiteres.
- Die Kinder brauchen ohnehin nur die Verben ihres Lehrwerks, und die bringen
  die Eltern per Foto mit. Eine Bibliothek würde vor allem Verben mitbringen,
  die nicht dran sind.

Konjugationsformen als Sprachfakten sind nicht urheberrechtlich geschützt,
eine *Datenbank* als Ganzes aber schon (Datenbankherstellerrecht). Die
eingebaute Prüftabelle (6.1, Punkt 4) ist deshalb selbst geschrieben und
nicht kopiert. Eine größere Bibliothek kommt frühestens in Phase 4.

## 7. Üben: Aufgaben, Modi, Bewertung

### 7.1 Wie die Aufgabe formuliert ist

| Variante | Beispiel | Bewertung |
|---|---|---|
| **a) Fremdsprache: Pronomen + Infinitiv + Zeit (deutsche Bezeichnung)** | **„nous · être · Präsens“**, Tabelle: **„Konjugiere *être* im Präsens“** | **Empfehlung für Phase 1.** Prüft nur die Konjugation, so wie Schulaufgaben fragen („Conjugue …“). |
| b) Deutsch | „wir – sein (Präsens)“ → „nous sommes“ | Mischt Übersetzen und Konjugieren. Fehler lassen sich schlecht zuordnen (Pronomen vergessen oder Form falsch?). Gut als **spätere Stufe „Sätze bilden“** (Phase 4), nicht als Grundmodus. |
| c) Englisch: Satz mit Lücke | „She ___ (watch) TV.“ | Sehr schulnah, braucht aber Beispielsätze. Phase 4, die Sätze könnten aus `vocab.example` kommen. |

Beim Aufdecken steht der deutsche Infinitiv klein dabei („être – sein“), damit
die Bedeutung mitläuft. Die Zeit wird kindgerecht deutsch benannt (Präsens,
Vergangenheit/simple past, passé composé), die Codes bleiben intern.

### 7.2 Modi

| Modus | Rolle | Begründung |
|---|---|---|
| **Papier + aufdecken + selbst bewerten** | **Standard (Phase 1)** | Schreiben auf Papier wie in der Schule, keine Tastatur, gleicher Ablauf wie Vokabeln schriftlich. |
| **Fototest „Verbtabelle“** | Phase 2, vor allem für Vokabeltests | Das Kind schreibt 2–3 Tabellen auf ein Blatt und fotografiert es, Claude liest. Gut als ehrlicher Probetest. Kostet einen API-Aufruf pro Foto (bestehende Grenze `MAX_TEST_READS`). |
| **Mündlich** (Azure) | Phase 3 | Laut sagen „nous sommes“ passt zum mündlichen Schwerpunkt der Waldorfschule und übt Liaison (*nous‿avons*). Die Erkennung kurzer, gleich klingender Formen (*parle/parles/parlent*) ist aber prinzipiell nicht unterscheidbar. Mündlich prüft also nur Aussprache und hörbare Formen, die Schreibung bleibt beim Papier. |
| Multiple Choice (4 Formen antippen) | optional, Phase 4 | Kein Tippen und schnell, aber nur Wiedererkennen statt Erinnern. Höchstens als Einstieg für ganz neue Verben. |
| Endungen tippen | nicht geplant | Tippen auf dem Handy ist an der Schule nicht gern gesehen. |

### 7.3 Strenger Vergleich (Fototest, Mündlich)

`src/lib/match.ts` ist für Vokabeln gebaut und für Konjugation **falsch**:
- `normalize` entfernt Akzente (*préfère* = *prefere*) und streicht „il“, „le“
  und „l'“ als Artikel. Das Pronomen „il“ würde also verschluckt.
- `allowedSlips` verzeiht bei bis zu 7 Buchstaben einen Tippfehler, also
  *parle* = *parles*. Genau das ist aber der Fehler, um den es geht.

Deshalb braucht es eine eigene Funktion `judgeForm` in `conjugation.ts`:
Groß-/Kleinschreibung und Leerzeichen sind egal, Apostroph-Varianten werden
vereinheitlicht (’ → '), Akzente und Endungen zählen voll. Höchstens fehlende
Akzente lassen sich als „fast richtig“ markieren (Hinweis anzeigen, Note
bleibt falsch oder richtig, das ist eine offene Frage). Alternativen mit „/“
(„he has got / he's got“) gelten beide.

### 7.4 FSRS

- Für jede Form gibt es einen eigenen `card_state` mit Schlüssel
  `conj:<tense>:<row>`. Die Noten sind binär `good`/`again` wie bisher.
- Die Abstände vor einem Vokabeltest werden über `examDueAt` verdichtet und
  gelten automatisch, sobald `loadStates` die `exam_vocab`-Zeilen
  `conj:<tense>` auf alle Zeilen ausweitet.
- Eine Tabelle ist fällig, wenn mindestens 3 Formen fällig sind, sonst werden
  die fälligen Einzelformen abgefragt (siehe 4.2).

## 8. Ablauf auf dem Handy (Skizze)

```
Startseite „Heute zu tun“
  ☐ Französisch mündlich 🎤
  ☐ Französisch schriftlich ✏️
  ☐ Französisch Verben ✏️        ← neu (nur wenn etwas fällig/neu ist oder ein Test ansteht)
  ☐ Englisch mündlich 🎤
  …

Tabellen-Aufgabe                      nach „Aufdecken“
┌───────────────────────────┐        ┌───────────────────────────┐
│ Französisch · Präsens     │        │ être – sein · Präsens     │
│                           │        │  ✅ je suis               │
│   Konjugiere              │        │  ✅ tu es                 │
│      être                 │        │  ❌ il/elle/on est   ←tippen
│   im Präsens.             │        │  ✅ nous sommes           │
│                           │        │  ✅ vous êtes             │
│ ✏️ Schreib alle Formen    │        │  ✅ ils/elles sont        │
│    auf dein Blatt.        │        │                           │
│                           │        │ Tippe an, was falsch war. │
│      [ Aufdecken ]        │        │        [ Fertig ]         │
└───────────────────────────┘        └───────────────────────────┘

Einzelform                            nach „Aufdecken“
┌───────────────────────────┐        ┌───────────────────────────┐
│   vous · faire · Präsens  │        │      vous faites          │
│      [ Aufdecken ]        │        │     ❌          ✅        │
└───────────────────────────┘        └───────────────────────────┘
```

- Gleiche Seite `/k/<kid>/lernen` mit `?art=verben&modus=schriftlich&lang=fr`,
  gleiche Offline-Outbox, gleiches `/api/review` (die Payload bekommt `key`
  statt `direction`) und gleiches `/api/rounds` (mit `kind: 'conj'`).
- Neue Verben: Vor der ersten Tabelle zeigt eine Karte „Neu: *faire* im
  Präsens“ die ganze Tabelle **zum Abschreiben**, ohne Bewertung (wie die
  rezeptive Einführung bei Vokabeln, `intro`). Ein paar Aufgaben später kommt
  dieselbe Tabelle aus dem Kopf (Abstand wie `INTRO_GAP`).
- Unregelmäßigkeiten werden beim Aufdecken farbig markiert (Endung bei
  regelmäßigen Verben, ganze Form bei unregelmäßigen), Hinweise aus `notes`
  stehen klein darunter.
- Wortwahl im UI wie immer: „üben“, nie „Pauken“.

## 9. „Heute zu tun“ und Runden

- `plan.ts`: neuer Eintrag pro Sprache **„<Sprache> Verben“**, zunächst nur
  schriftlich (`doneKey` wird zu `lang:style:kind`, alte Runden ohne `kind`
  zählen als `vocab`).
- Damit die Liste nicht von 4 auf 6 Einträge pro Tag wächst: Der Verben-Eintrag
  erscheint **nur**, wenn Formen fällig oder neu sind oder ein Test mit Verben
  ansteht. Ein Verbtest färbt den Eintrag wie bei Vokabeln („Test am
  Freitag!“).
- Serien und Tagesziel: Eine Verbrunde zählt wie jede andere Runde
  (`allTodosDone` bezieht den Eintrag nur ein, wenn er an diesem Tag
  angezeigt wurde).
- Punkte: Der Trigger `reviews_points` gibt Punkte pro Antwort, also 6 für
  eine Tabelle. Das ist vertretbar, weil eine Tabelle mehr Arbeit ist. Zu
  prüfen ist, dass `extra`-Zeilen keinen Punkte-Farmmodus ergeben (eventuell
  den Trigger auf `mode != 'extra' OR direction NOT LIKE 'conj:%'`
  einschränken).

## 10. Vokabeltests mit Konjugation

- `create_exam` / `update_exam` bekommen einen zusätzlichen Parameter
  `conjugations: [{ verb, tense }]` oder `conj_tags` (alle Verben mit Tag X in
  Zeit Y). Gespeichert wird das als `exam_vocab(vocab_id, 'conj:<tense>')`.
- Ein Test kann Wörter und Verben mischen („Unit 3: Vokabeln + être/avoir“).
- Bereitschaft: `examReadiness` gruppiert schon heute nach `vocabId`. Ein Verb
  zählt dann als *ein* Eintrag und ist „sicher“, wenn alle Formen zuletzt
  richtig waren. Der Text braucht eigene Wörter („3 von 4 Verben sitzen“).
- Für einen Test üben: Die Verbrunde ist auf die Testverben begrenzt.
  Tabellen haben Vorrang, weil Tests meist Tabellen abfragen.
- Probetest per Foto (Phase 2): ein Blatt mit 2–3 Tabellen, `tests.items`
  bekommt je Zeile ein Item (`key`, `prompt`, `expected`). Die Bewertung
  läuft über `judgeForm` statt `judgeAnswer`. `transcribe.ts` braucht einen
  Systemprompt-Zusatz: Tabellenzeilen statt nummerierter Antworten, Akzente
  exakt übernehmen.

## 11. MCP-Werkzeuge

Neu (in `src/lib/mcp/tools.ts` oder eigener Datei `conj-tools.ts`):

| Werkzeug | Zweck |
|---|---|
| `add_conjugation` | `list`, `verb` (bestehende Vokabel per Text/ID; fehlt sie, wird sie mit `native` angelegt), `tense`, `rows: [{ row?, cue, text, notes? }]`, `source: photo \| parent \| ai`. Antwortet mit der Tabelle und Regelwarnungen. Bei `source=ai` als Vorschau, freigeschaltet erst mit `confirm=true`. Mehrere Verben auf einmal möglich (`items: [...]`), wie bei `add_vocab`. |
| `list_conjugations` | Formen einer Liste, optional nach Verb/Zeit, mit Status (bestätigt/unbestätigt) und Lernstand pro Form für ein Kind. |
| `update_conjugation` | Einzelne Zeilen korrigieren (z. B. nach einer Problemmeldung). |
| `delete_conjugation` | Verb × Zeit entfernen, erst Vorschau, dann `confirm=true`. |
| `set_conjugation_practice` | Pro Kind und Liste: welche Zeiten geübt werden, oder aus. |
| `create_exam` / `update_exam` | erweitert um `conjugations` (siehe 10). |
| `kid_progress` | zusätzlich: „Verben: 12 Formen sicher, 3 am Lernen (vous faites, ils font, ils vont)“. |

`INSTRUCTIONS` bekommt einen Absatz: Formen nur aus Unterlagen übernehmen;
wenn die KI Formen ergänzt, `source=ai` angeben und die Tabelle den Eltern zur
Bestätigung zeigen; Pronomen vollständig angeben, mit Elision („j'ai“).
Typischer Ablauf: Foto der Grammatikseite → `add_conjugation` →
`set_conjugation_practice` (falls nötig) → bei Bedarf `create_exam`.

## 12. Einführung in Phasen

**Phase 1: MVP „Verben schriftlich“**
- Migration `0015_conjugation.sql`
- `src/lib/conjugation.ts`: Schlüssel, Regelprüfer für -er und englisch -s,
  Prüftabelle für être/avoir/aller/faire/to be/have got, `judgeForm` und
  Paketbau (Tabelle oder Einzelform, Gewichte), alles mit Unit-Tests
- `buildConjPackage`, `recordReview` mit `key`, Lernseite mit Tabellenansicht
  und Zeilen-Antippen, Einführung neuer Verben
- „Heute zu tun“-Eintrag „Verben“ (bedingt), `rounds.kind`
- MCP: `add_conjugation`, `list_conjugations`, `update_conjugation`,
  `delete_conjugation`, `set_conjugation_practice`
- Elternansicht: Formen einer Liste anzeigen (nur lesen)

**Phase 2: Vokabeltests und Fototest**
- `create_exam` mit Verben, Bereitschaft für Verben, „Für den Test üben“
- Probetest „Verbtabelle“ per Foto mit strenger Bewertung

**Phase 3: Mündlich**
- Formen laut sagen, Azure-Aussprachebewertung mit Referenztext „nous
  sommes“. Bewertet wird nur, was hörbar ist, gleich klingende Formen zählen
  über die Selbstkontrolle.

**Phase 4: Später**
- Satzaufgaben (Lücke im Beispielsatz, Deutsch → Fremdsprache)
- Englische Stammformen (go – went – gone) als eigene „Zeit“ `stems`
- Multiple Choice als Einstieg
- Eventuell eine Verbbibliothek mit sauberer Lizenz

## 13. Offene Fragen an Levin

1. **Tabelle oder Einzelformen:** Passt der Vorschlag „Plan pro Form, neue
   Verben und viele fällige Formen als Tabelle, sonst Einzelform“? Oder sollen
   die Kinder *immer* ganze Tabellen schreiben, weil die Schule so abfragt?
2. **Zeilen antippen:** Ist „Tippe an, was falsch war“ für die Kinder
   machbar, oder lieber eine Gesamtnote pro Tabelle (einfacher, aber
   ungenauer)?
3. **Pronomen mitschreiben?** Schreiben die Kinder „je suis“ oder nur „suis“?
   Was verlangt die Lehrkraft? Davon hängt ab, was beim Aufdecken und beim
   Fototest als richtig gilt.
4. **Akzente:** Zählt ein fehlender Akzent (*etes* statt *êtes*) im Fototest
   als falsch oder als „fast richtig“?
5. **Eigener To-do-Eintrag oder Teil der schriftlichen Runde?** Ich schlage
   einen eigenen Eintrag „Verben“ vor, der nur bei Bedarf erscheint. Die
   Alternative: Verbaufgaben mischen sich in die normale schriftliche Runde,
   ohne zusätzlichen Eintrag.
6. **Englisch:** Volle Sechsertabellen (auch „I play, you play …“) oder nur
   die kritischen Zeilen (3. Person, to be, have got, Verneinung, Frage)? Mein
   Vorschlag ist nur die kritischen Zeilen, die Eltern bzw. die KI tragen sie
   so ein.
7. **Welche Zeiten jetzt?** Was ist gerade in Klasse 5 dran (Französisch und
   Englisch)? Gibt es ein Foto der aktuellen Grammatikseite als Testfall für
   Phase 1?
8. **KI-Formen:** Reicht „KI darf ergänzen, Eltern bestätigen per
   `confirm=true` im Chat“, oder sollen nur Formen vom Foto erlaubt sein?
9. **Punkte:** 1 Punkt pro Form, also 6 pro Tabelle, oder eine Tabelle
   pauschal wie eine Aufgabe?
10. **Klasse:** Sollen die Klassenadmins die Verben für alle eintragen (wie
    Klassenlisten)? Technisch ist das automatisch so, weil die Formen an der
    Liste hängen.

## Entscheidungen (vorläufig)

Für das MVP gelten die Empfehlungen dieses Plans. Alles lässt sich nach Levins
Feedback ändern.

1. **Tabelle oder Einzelformen:** Plan pro Form. Tabelle, wenn das Verb in der
   Zeit neu ist oder mindestens 3 Formen fällig sind, sonst Einzelformen.
2. **Zeilen antippen:** Ja. Nach dem Aufdecken sind alle Zeilen ✅, das Kind
   tippt die falschen an (❌), dann „Fertig“.
3. **Pronomen mitschreiben:** Ja. Die Formen werden mit Pronomen gespeichert
   („j'ai“, „nous sommes“) und so beim Aufdecken gezeigt.
4. **Akzente:** Im MVP bewertet sich das Kind selbst. Der Hinweis beim
   Aufdecken lautet „Stimmt es genau so, mit allen Buchstaben und Akzenten?“.
   Der strenge Vergleich (`judgeForm`) kommt mit dem Fototest (Phase 2).
5. **Eigener To-do-Eintrag:** Vorerst keiner. Solange es experimentell ist,
   gibt es nur eine eigene Seite `/k/<kind>/verben`. Sie ist erreichbar über
   den kleinen Link „Verben üben (experimentell)“ unten auf der Startseite des
   Kindes und nicht über „Heute zu tun“. Später soll der Eintrag „Verben“ nur
   bei Bedarf erscheinen (Abschnitt 9).
6. **Englisch:** Nur die kritischen Zeilen (3. Person, to be, have got). Die
   Zeilen sind frei, es gibt keinen Zwang zu sechs Zeilen.
7. **Zeiten:** Zunächst Präsens bzw. simple present. Das Werkzeug nimmt aber
   jede Zeit an (`present`, `past`, `passe_compose` usw.).
8. **KI-Formen:** Sind erlaubt. Bei `source=ai` zeigt das Werkzeug ohne
   `confirm=true` nur eine Vorschau und speichert nichts. Erst der zweite
   Aufruf mit `confirm=true` trägt die Formen ein. Fotos (`photo`) und
   Elterneingaben (`parent`) gelten sofort als bestätigt.
9. **Punkte:** Solange es experimentell ist, gibt es **keine** Punkte. Verben
   zählen nicht für Tagesziel, Serie, Abzeichen oder „Heute zu tun“, und die
   Elternübersicht zeigt sie nicht. Später kommt 1 Punkt pro Form.
10. **Klasse:** Die Formen hängen an der Liste und werden deshalb automatisch
    mit der Klasse geteilt. Ändern dürfen sie dieselben Leute, die die Liste
    ändern dürfen.

## Umsetzung Phase 1 (MVP, experimentell)

- **Migration `0015_conjugation.sql`** (rein additiv): Tabelle `verb_forms` wie
  in 5.2, dazu `conj_reviews` als eigenes Antwortprotokoll. Abweichung vom
  Plan: Die Antworten landen nicht in `reviews`, damit der Punkte-Trigger,
  Tagesziel, Serie und Abzeichen sie nicht sehen. `kid_lists.conj_tenses` und
  `rounds.kind` kommen erst mit „Heute zu tun“, ebenso
  `set_conjugation_practice`. Bis dahin übt das Kind alle bestätigten Formen
  seiner aktiven Listen.
- **Lernstand:** liegt in `card_state` mit `direction = 'conj:<tense>:<row>'`.
  Vokabelabfragen filtern `direction NOT LIKE 'conj:%'` an diesen Stellen:
  `introducedOn` (Neue-Wörter-Budget) und `kidProgress.hardest` in
  `src/lib/db.ts` sowie die Karten- und Sprachabfragen in `loadStats`
  (`src/lib/gamification/store.ts`).
- **`src/lib/conjugation.ts`** (rein, mit Unit-Tests): Schlüssel, Pronomen,
  Regelprüfer (französisch -er mit -ger/-cer, englisch 3. Person -s/-es/-ies,
  have → has), Prüftabelle (être, avoir, aller, faire, to be, have got) und
  der Rundenbau `buildConjTasks`. Eine Tabelle zählt 3 Aufgaben, eine
  Einzelform oder eine Einführung 1. Gedeckelt wird bei `roundCap` (10) und
  nach 6 Minuten. Pro Tag kommen höchstens 2 neue Verb×Zeit-Paare dazu. Ein
  neues Verb erscheint erst als Tabelle zum Abschreiben und zwei Aufgaben
  später aus dem Kopf. Nicht fällige Zeilen einer Tabelle werden als `extra`
  verbucht.
- **`src/lib/conj-db.ts`**: Eintragen, Anzeigen, Korrigieren und Löschen,
  Rundenbau für Kinder, `recordConjReview`.
- **MCP** (`src/lib/mcp/conj-tools.ts`): `add_conjugation`,
  `list_conjugations`, `update_conjugation`, `delete_conjugation` (erst
  Vorschau, dann `confirm=true`).
- **Kinderseite** `/k/<kind>/verben` (`src/scripts/verbs.ts`, API
  `/api/conj-review`): Die Kopfzeile trägt das Abzeichen „Experimentell“.
  Antworten, die nicht abgeschickt werden konnten, sammelt eine kleine
  Offline-Outbox. Die Wiederholung „Zum Schluss nochmal“ gibt es hier noch
  nicht.
- **Feature-Flag:** Die Variable `CONJUGATION=off` (wrangler vars) schaltet
  Seite, Link und API ab. Standard ist an. Sichtbar wird die Funktion für ein
  Kind aber erst, wenn es in einer aktiven Liste mindestens ein Verb mit
  bestätigten Formen gibt. Damit sieht sie praktisch nur, wer Verben
  einträgt.
- **Noch nicht drin:** „Problem melden“ auf der Verbseite, Vokabeltests mit
  Verben, Fototest und `judgeForm`, Mündlich, Elternansicht der Formen
  (Eltern sehen sie per `list_conjugations`).
