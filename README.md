# Vokabeltrainer

Vokabeltrainer für die Kinder, gebaut fürs Tablet. Ein Elternteil meldet sich einmal über
`id.fws-maschsee-test.de` (Zitadel der Freien Waldorfschule Hannover-Maschsee) an, danach tippen die Kinder ihr Profil an und lernen:

Vor jeder Runde wählt das Kind, **wie** es übt (auf der Kinderseite zwei Knöpfe, sonst eine
Auswahlseite):

**✏️ Schriftlich**
1. Das Wort erscheint (🔊 liest es vor, neue Fremdwörter einmal automatisch).
2. Das Kind schreibt die Lösung auf einen Zettel, tippt **Aufdecken** und bewertet ehrlich:
   nur noch ❌ **Falsch** · ✅ **Richtig** (kein „Fast“ mehr; `again` / `good` im Lernplan). Beim
   Aufdecken steht die Regel dabei: „Nur richtig, wenn es genau so dasteht – mit Artikel und Akzenten.“

**🎤 Mündlich**
1. Vor der ersten Karte tippt das Kind **„Los geht's“** – dieser Tipp öffnet das Mikrofon (iPad-Safari
   braucht dafür eine Berührung). Der Mikrofon-Stream bleibt für die Runde offen; bei jeder neuen Karte
   hört die App sofort zu (roter Punkt, Pegel), das Kind sagt die Lösung und tippt **✅ Prüfen**
   (behalten wird ab kurz vor dem ersten Laut, höchstens 9 s).
2. Die Aufnahme geht als 16-kHz-WAV an den Server, der sie an **Azure AI Speech** weiterreicht. Zwei
   Anfragen laufen parallel: eine reine Erkennung entscheidet, *was* gesagt wurde (dieselbe unscharfe
   Prüfung wie beim Test, für Gesprochenes etwas strenger: kurze Wörter müssen stimmen), eine
   **Aussprachebewertung** (Pronunciation Assessment, Referenz = Lösung, Granularität Phonem) sagt,
   *wie gut*. Getrennt, weil die Referenz die Erkennung verbiegt: ein „the house“ gegen die Referenz
   „the mouse“ kommt als „the mouse“ (88/100) zurück.
3. **Richtig und gut ausgesprochen** (Ampel grün oder keine Bewertung, z. B. deutsche Antworten):
   „✅ Richtig!“ für ≈ 1,5 s, dann kommt die nächste Karte von selbst (leichtes Vibrieren, wo es geht).
4. **Sonst** wartet die App: ✅ Richtig / ❌ Nicht ganz, was verstanden wurde, die richtige Lösung (bei
   falscher Antwort vorgelesen) und das **Aussprache-Feld**: Ampel und Punkte gesamt, jedes Wort farbig
   nach `AccuracyScore` (grün ≥ 80, gelb 60–79, rot < 60; ausgelassene/falsch ausgesprochene Wörter
   markiert). Dazu ein **Tipp von Claude** (`claude-sonnet-5-5`, ein, zwei konkrete Sätze zu den
   schwachen Wörtern und Lauten, getrennt nachgeladen). „War doch richtig“ / „War doch falsch“, **Weiter**.
5. 🗣️ **Nochmal sprechen** (beliebig oft) bewertet nur die Aussprache des Fremdworts und zeigt den
   Fortschritt („Besser! 72 → 88“); es ändert weder die Bewertung noch den Lernplan und speichert keine
   Antwort. 🔊 **Anhören** spielt die Lösung. 🤷 **Weiß ich nicht** zeigt die Lösung (zählt als falsch).
6. Rückfall auf Selbstbewertung: nichts verstanden → noch mal sagen oder **Selbst prüfen**; Mikrofon
   verweigert/nicht vorhanden, Dienst gestört oder nicht eingerichtet → für den Rest der Runde
   Aufdecken + ❌/✅ mit Hinweis. Sprachen ohne Azure-Stimme (Latein) prüft das Kind immer selbst.
7. **Mikrofon freigeben:** Am Rundenende, beim Verlassen der Seite (auch per Seitenwechsel in der App),
   bei `pagehide`/`beforeunload` und sobald die Seite verdeckt wird (App-Wechsel, Bildschirm aus)
   werden alle Spuren gestoppt und der AudioContext geschlossen – die „Mikrofon an“-Anzeige verschwindet.
   Zurück auf der Seite hört die App erst nach einem Tipp („🎤 Zuhören“) wieder zu. Schriftlich und beim
   Foto-Test wird das Mikrofon nie geöffnet (`src/scripts/recorder.ts`, Debug-Hook `window.__vtMic()`).

Jede Antwort speichert, **wie** sie gegeben wurde (`reviews.style`: `written`, `oral`, `photo`) – für
„Beide Modi“ und „Aussprache-Profi“.

**Eine Runde ist begrenzt durch Aufwand, nicht durch Erfolg:** Sie hat feste Aufgaben (Standard 10,
wählbar 10 / 15 / 20, höchstens 20) und dauert höchstens etwa 6 Minuten (danach endet sie nach der
aktuellen Karte). Jede Antwort, richtig oder falsch, verbraucht eine Aufgabe; der Fortschrittsbalken
zeigt „Aufgaben geschafft / Aufgaben“; die Aufgaben sind immer verschiedene Karten. Danach kommt
**„Zum Schluss nochmal“**: die falsch beantworteten Wörter je genau **einmal** (höchstens 5, die
zuletzt falschen; ist die Zeit schon um, höchstens 3), egal ob richtig oder falsch – keine Schleife.
Richtig heißt es „Jetzt sitzt es! 🎉“, der Balken zeigt „Nochmal: 2/3“, der Schluss „3 Wörter beim
zweiten Versuch richtig“. Gewertet wird nur die erste Antwort (FSRS macht das Wort bald wieder fällig),
die Wiederholung am Ende zählt nur als Übung.
Auch wer viel falsch hatte, bekommt ein „Geschafft!“. Begründung und Quellen: `src/lib/packages.ts`. Ältere gespeicherte
Bewertungen „fast“ (`hard`) bleiben gültig; die Lernverfahren kennen sie weiterhin.

## Heute zu tun, Pakete und Extra-Runden

Die Startseite des Kindes zeigt oben groß **„Heute zu tun“**: jede zugewiesene Sprache in **beiden
Arten**, z. B. „Französisch mündlich“, „Französisch schriftlich“, „Englisch mündlich“, „Englisch
schriftlich“ (mehrere Listen einer Sprache zählen einmal; ohne Spracherkennung nur schriftlich). Jeder
Eintrag ist ein Knopf, der die passende Runde startet (`/k/<kind>/lernen?lang=fr&modus=muendlich&n=…`).
Abgehakt ✅ (mit kleiner Animation) wird er, sobald heute eine Runde in dieser Sprache und Art fertig
wurde: Die Lernseite meldet das Rundenende über `POST /api/rounds` (Tabelle `rounds` mit `lang`,
`style`, `list_id`, `exam_id`; die Runden-ID kommt aus der Seite, Wiederholungen sind harmlos).
Steht für die Sprache ein Vokabeltest an, mischen ihre Runden Testwörter und übrigen Wortschatz
(**Testmischung**, siehe Vokabeltests) und sind markiert („Test am Freitag!“, „5 Testwörter + 5 aus
deinem Wortschatz“). Hinweise wie „Seit 5 Tagen nicht geübt – heute wieder
dran?“ kommen dazu. Nichts türmt sich auf: Nach einem ausgelassenen Tag stehen einfach wieder die
heutigen Aufgaben da, nie „du schuldest 80 Karten“ (FSRS kümmert sich um das Fällige). Der Tag ist damit gedeckelt: jede Aufgabe ist genau eine Runde (≤ 10 Aufgaben bzw. ~6 Minuten).
Für Punkte und Abzeichen gilt ein Tag als geschafft, wenn alle Aufgaben erledigt sind (Tagesziel „x von y Aufgaben“;
`daily_goal` in Karten zählt nur, solange ein Kind keine Listen hat). Logik: `src/lib/plan.ts`,
`kidTodos` in `src/lib/db.ts`.

Daneben stellt sich das Kind frei ein **Paket** zusammen: Sprache, Liste, Richtung, schriftlich oder
mündlich und 10 / 15 / 20 Aufgaben (ältere Links mit 50 oder `all` werden zu 20). URL:
`/k/<kind>/lernen?n=20&list=…|lang=…|tag=…|exam=…&modus=schriftlich|muendlich&richtung=gemischt|hin|zurueck`.
Eine Runde hat immer **eine Sprache** (ohne Angabe die mit den meisten fälligen Karten); Listen
derselben Sprache werden gemischt. Gefüllt wird (`src/lib/packages.ts`):

1. fällige Karten (die am längsten überfälligen zuerst),
2. neue Wörter **reihum aus den Listen** der Sprache (die zuletzt zugewiesene Liste zuerst, dann im
   Wechsel – eine neue Unit wartet nicht, bis eine große ältere Liste durch ist), gezählt in **Wörtern** (nicht Karten). **Kein Tageslimit** – begrenzt ist nur die
   Runde („Lerneinheit“): höchstens **3 brandneue Wörter pro Runde** (`NEW_WORDS_PER_ROUND`), in einer
   Runde, die das Kind selbst anfordert („Weiter üben“, „Englisch üben“), höchstens 4. Ein neues Wort
   kostet zwei Aufgaben (Kennenlernen + Abfrage). In den **3 Tagen vor einem Test** der Sprache kommen
   keine neuen Wörter aus dem Wortschatz dazu; Testwörter plant die Testmischung (s. u.). Die alte
   Kind-Einstellung `daily_new_limit` wird nicht mehr verwendet,
3. freie Plätze: eine **gewichtete Zufallsauswahl** aus den übrigen (nicht fälligen) Wörtern
   (`restWeight`/`weightedOrder`): wacklige Wörter (zuletzt falsch, Multiple Choice, geringe
   FSRS-Stabilität) und lange nicht gesehene kommen öfter dran; **Wörter von heute nur, wenn sonst
   nichts mehr da ist**. Jedes Wort kommt pro Runde höchstens einmal dran. Reicht das nicht, füllen
   **weitere neue Wörter** die Runde (außer kurz vor einem Test); ist die Liste erschöpft, endet die
   Runde früher. Der Zufall ist je Kind und Zeitpunkt geseedet (Tests deterministisch).

**Eine Regel für Antworten** (`recordReview` in `src/lib/db.ts`): Jede bewertete erste Antwort eines
Worts in einer Runde zählt – fällig oder nicht. Sie ist eine FSRS-Wiederholung mit der echten
verstrichenen Zeit (eine verfrühte Wiederholung lässt die Stabilität nur wenig wachsen, eine am
selben Tag gar nicht). Am Tag, an dem ein Wort kennengelernt wird, ist die Antwort nur ein
**Lernschritt**: das Wort ist morgen fällig, die erste echte FSRS-Wiederholung kommt an einem späteren
Tag. Damit rutscht ein gerade geübtes Wort nach hinten, und die nächste Runde bringt andere Wörter.
Wiederholungen „Zum Schluss nochmal“ und Kennenlernkarten werden als `practice` geloggt und setzen nur
`card_state.last_seen_at`. Die Spalte `reviews.mode` bleibt als Verlauf (`extra` von älteren Clients
wird wie `learn` behandelt). Für Testwörter gelten dieselben Auswahlregeln (`pickExamWords`).

**Englisch und Französisch sind getrennte Welten:** alles (neue Wörter, Grenzen, Testplanung,
Auswahl) wird je Sprache berechnet; was in einer Sprache passiert, ändert nichts an der anderen.

Auf der Startseite gibt es je Sprache eine Abkürzung **„Englisch üben“** (10 Aufgaben); am Ende jeder
Runde **„Weiter üben (10 mehr)“** und **Anpassen** (10 / 15 / 20). Diese Runden (`mehr=1`) bringen
fällige, dann neue, dann die gewichtete Auswahl – andere als heute schon geübt, wo möglich.
Ein Paket hat nie mehr Karten als die Runde Aufgaben. Auch Test- und Extra-Runden sind gedeckelt; „bis alles sitzt“-Schleifen gibt es nicht mehr.

**Tagesplan** (`src/lib/daily-plan.ts`, Tabelle `daily_plans`, `migrations/0016_daily_plans.sql`): Ein
Cron-Trigger (`0 3 * * *` UTC = 4/5 Uhr in Deutschland, `scheduled()` in `src/worker.ts`) plant für jedes
Kind den deutschen Kalendertag: die Aufgaben von „Heute zu tun“, je Sprache die neuen Wörter der Aufgaben
und bei einem anstehenden Test die Testwörter, die heute eingeführt werden (alle spätestens 3 Tage vor dem
Test, vorne geladen). Die App liest den Plan; fehlt er (neues Kind, Cron ausgefallen) oder haben sich Listen
oder Tests geändert, baut sie ihn mit derselben Funktion neu (`ensureDailyPlan`, idempotent).

## Test schreiben 📝

Auf der Startseite des Kindes: **Test schreiben** wählt 8 Wörter aus den aktiven Listen (bevorzugt
schon gelernte, sonst beliebige; Richtung wie zugewiesen, bei „beide“ eine davon) und zeigt sie
nummeriert. Das Kind schreibt „1. …, 2. …“ auf Papier und fotografiert den Zettel. Das Foto wird im
Browser auf max. 1600 px verkleinert, an den Server geschickt und **nicht gespeichert**:
Claude (`claude-sonnet-5-5`, offizielles `@anthropic-ai/sdk`, Structured Outputs, `effort: low`,
Server-Fallback bei Ablehnung) schreibt nur ab, was dasteht – inkl. Rechtschreibfehlern. Das Modell
bekommt je Nummer nur die erwartete *Sprache*, nie die Lösung. Bewertet wird in der App mit einer
unscharfen Prüfung: Artikel und Akzente egal, ein kleiner Tippfehler zählt **richtig**, die richtige
Schreibweise wird aber angezeigt; sonst falsch (nur noch richtig/falsch).
Das Kind sieht pro Nummer, was gelesen wurde, die Lösung und die Bewertung und kann jede korrigieren
(„war doch richtig“ / „doch falsch“), dann **Fertig** → „6 von 8 richtig“. Klappt das Lesen nicht:
neues Foto oder **selbst korrigieren** (Lösungen aufdecken, ❌ ✅).

Jede Antwort geht als Abfrage mit `mode = 'test'` in den Lernplan (wie beim Lernen, also mit
Wirkung auf die Wiederholungstermine – eine aufgeschriebene Antwort ohne Hilfe ist ein mindestens so
guter Beleg wie eine Lernkarte), bleibt in `reviews` aber vom Lernen unterscheidbar. Tests liegen in
D1 (`tests`, `migrations/0002_tests.sql`); Eltern sehen sie auf der Kind-Seite, Claude im Tool
`kid_progress`. Pro Test werden höchstens 5 Fotos gelesen (je ca. 1 Cent).

Secret: `wrangler secret put ANTHROPIC_API_KEY`. Lokal liest mit `TRANSCRIBE_STUB=1` in `.dev.vars`
ein Platzhalter „die Lösungen mit einem Tippfehler“ (nur auf localhost wirksam); für echtes Lesen
stattdessen `ANTHROPIC_API_KEY=…` in `.dev.vars` eintragen.

## Vorlesen und Sprache (Azure AI Speech) 🔊

- **Vorlesen** überall mit Azure-Neural-Stimmen statt der Browserstimme: `GET /api/audio/<sprache>/<text>`
  (hinter dem Login, eine feste URL je Text, `cache-control: private, max-age=31536000, immutable`; der
  PWA-Service-Worker cacht `/api/audio/` cache-first). Der Server holt den Clip aus **R2**
  (`vokabeltrainer-audio`, Binding `AUDIO`; Schlüssel `tts/azure/<stimme>/sha256(stimme, tempo, text)`)
  oder erzeugt ihn per REST (SSML, `-10 %` Tempo, mp3 24 kHz/48 kbit) und legt ihn ab.
- **Vorab erzeugen:** `add_vocab`, `update_vocab` (geänderter Text) und `update_list` (geänderte
  Sprache) legen je Text eine Nachricht `{text, lang}` in die **Queue** `vokabeltrainer-tts`
  (dedupliziert, `sendBatch`). Der `queue()`-Handler in `src/worker.ts` erzeugt fehlende Clips unter
  demselben Schlüssel (vorhandene werden übersprungen); Fehler → `retry` mit Backoff, nach 5 Versuchen
  in die Dead-Letter-Queue `vokabeltrainer-tts-dlq`. Hängt die Queue, erzeugt die Abspiel-Route den
  Clip beim ersten Tippen (≈ 0,8 s). Einmalig für alle vorhandenen Wörter:
  `NODE_USE_ENV_PROXY=1 node scripts/backfill-tts.mjs` (`--dry-run` zählt nur).
- **Stimmen** (`src/lib/voices.ts`): en-GB Sonia, fr-FR Denise, es-ES Elvira, it-IT Elsa, de-DE Katja,
  nl-NL Fenna, pt-PT Raquel, ru-RU Svetlana, pl-PL Zofia, tr-TR Emel, zh-CN Xiaoxiao, ja-JP Nanami,
  el-GR Athina, sv-SE Sofie, da-DK Christel (Standard-Neural: klar und günstig; HD-Stimmen wären
  doppelt so teuer und bei Einzelwörtern kaum besser). Latein hat keine Stimme: kein 🔊.
- **Rückfall:** Kann der Server nicht vorlesen (Previews ohne Schlüssel, Störung), liest die
  Browserstimme (`speechSynthesis`) – nur als dieser Notfall. Die Browser-Spracherkennung
  (`webkitSpeechRecognition`) ist entfernt.
- **Erkennung:** `POST /api/speech?vocab=…&direction=…&target=answer|foreign` mit WAV-Body (im Browser
  per Web Audio aufgenommen und auf 16 kHz mono 16 bit umgerechnet, `src/lib/wav.ts`; max. 10 s). Die
  erwartete Lösung lädt der Server aus D1. `POST /api/speech/comment` holt den Claude-Kommentar.

Azure-Ressourcen: Ressourcengruppe `vokabeltrainer`, Speech-Ressource `vokabeltrainer-speech`
(S0, `germanywestcentral`); Var `AZURE_SPEECH_REGION`, Secret `AZURE_SPEECH_KEY`
(`wrangler secret put AZURE_SPEECH_KEY`). Gemessen (Dez. 2026, aus Deutschland): Vorlesen ≈ 0,7–0,9 s
beim ersten Mal, danach aus R2 ≈ 20 ms; Erkennung + Aussprache parallel ≈ 0,95–1,05 s.

**Kosten** (Listenpreise S0, grob): Vorlesen 15 $ je 1 Mio. Zeichen – ein Wort wird nur einmal erzeugt,
1000 Wörter ≈ 15 000 Zeichen ≈ 0,25 $. Erkennung ≈ 1 $ je Audiostunde, Aussprachebewertung ähnlich; eine
Antwort (≈ 3 s, zwei Anfragen) ≈ 0,002 $, 100 Karten am Tag ≈ 5 $ im Monat. Claude-Kommentar nur bei
falsch/schwach, je ≈ 0,002 $. R2 und Queues liegen im kostenlosen Rahmen.

## Punkte, Level & Abzeichen 🏅

- **Punkte** für jede Antwort (✅ 10, 🤔 5, ❌ fürs Probieren 2 – auch beim freien Üben und im Test), +20 für
  jede geschaffte Runde, +30 extra für eine perfekte Runde (≥ 5 Karten, alle beim ersten Mal), +30 je
  Test, +50 extra für einen fehlerfreien Test, +25 je Abzeichen. Punkte liegen in einem Ledger
  (`points_ledger`, Antworten und Tests per SQL-Trigger): Löschen einer Liste oder ein verpasster Tag
  nimmt nie Punkte oder Abzeichen weg.
- **12 Level** von 🐣 Wortsucher bis 🐉 Vokabel-Legende.
- **Tagesziel** (Standard 20 Karten, Ring auf der Startseite) und **Wochenziel** (Standard 5 von 7
  Tagen, Mo–So). Ein Tag zählt als *geübt*, wenn das Tagesziel erreicht oder eine ganze Runde beendet
  wurde; ein bisschen Üben zeigt einen kleinen Punkt, ein verpasster Tag bleibt einfach leer.
  Beides per MCP `update_kid` (`daily_goal`, `weekly_goal`).
- **Serie**: aktuell und Rekord; freundliche Sprüche („Du hast die letzten 6 Tage super
  durchgehalten! 🔥“, nach einer Pause „Schön, dass du wieder da bist!“), nie beschämend.
- **23 Abzeichen** (`src/lib/gamification/rules.ts`, reine Funktionen über Kennzahlen): Erste 10
  Wörter, Erste Runde, 50/100/500 sicher, 3/7/30 Tage am Stück, Tagesziel, Zielsicher, Wochenziel, 4 Wochen in Folge,
  Perfekte Runde, Erster/Perfekter Test, Frühaufsteher, Nachteule, Mehrsprachig, Beide Modi,
  Aussprache-Profi, Comeback, Fleißbiene, Testheld (versteckt bis Klassenarbeiten angebunden sind).
  „Beide Modi“/„Aussprache-Profi“ erkennen Antwortarten am Namen in `reviews.mode` (oder einer Spalte wie
  `input`), z. B. `oral`/`spoken` bzw. `pronunciation`.
- Nach jeder Runde meldet das Tablet `POST /api/rounds` (nachdem alle Antworten übertragen sind), nach
  einem Test liefert `/api/tests/<id>/finish` dasselbe mit: neue Abzeichen, Level-Aufstieg und
  geschafftes Tagesziel werden mit CSS-Konfetti gefeiert (ohne Animation bei
  `prefers-reduced-motion`). Übersicht für das Kind: `/k/<kind>/abzeichen`; Eltern sehen Level, Punkte,
  letzte 7 Tage und Abzeichen auf der Kind-Seite, Claude in `kid_progress`.
  Schema: `migrations/0005_gamification.sql`.

## Problem melden ⚑

Auf der Lernkarte (auch nach dem Aufdecken bzw. nach der Bewertung) gibt es oben rechts einen kleinen
Knopf **„⚑ Problem melden“**. Er öffnet „Was ist los?“: Schnellauswahl (Wort falsch vorgelesen ·
Antwort falsch bewertet · Vokabel oder Übersetzung falsch · Mikrofon/Technik · Sonstiges), ein großes
Mikrofon für eine kurze Sprachnachricht (bis 30 s; das Mikrofon wird beim Schließen freigegeben), ein
optionales Textfeld und die Frage **„Sollen wir die Infos zu dieser Vokabel mitschicken?“**. Nur bei
„Ja“ werden Kartenkontext (Vokabel, Richtung, Modus, vorgelesener Clip + Azure-Stimme, Antwort/Transkript,
Bewertung, Seiten-URL, Build-ID, User-Agent) und die Audiodatei (R2 `reports/<id>.wav`) gespeichert;
sonst nur Kategorie, Beschreibung, Zeit, Kind und Familie.

- `POST /api/reports` (Login, Kind muss zur Familie gehören): Sprachnachricht → Azure-Erkennung (de-DE),
  danach ein kurzer Claude-Aufruf (Sonnet 5.5, strukturierte Ausgabe) für Ein-Zeilen-Zusammenfassung,
  Kategorievorschlag und Hinweis zum Nachstellen. Fällt eins davon aus, wird trotzdem gespeichert.
  Tabelle `problem_reports` (`migrations/0011_problem_reports.sql`).
- Offline wartet die Meldung in einem eigenen Outbox-Eintrag (`localStorage` `vt-report-outbox`) und
  geht beim nächsten Online-Sein (auf dem Lernbildschirm) raus.
- MCP: `list_problem_reports` (Standard: offene der eigenen Familie, mit Zusammenfassung und Kontext)
  und `resolve_problem_report` (id, Notiz). Wer App-Admin ist (`ADMIN_EMAILS`, Var in `wrangler.jsonc`,
  kommagetrennt; altes `REPORT_ADMIN_EMAILS` gilt als Fallback), sieht mit `all=true` die Meldungen aller Familien. Die Sprachnachricht ist
  eingeloggt unter `/api/reports/<id>/audio` abrufbar.
- Die Lernseite meldet die aktuelle Karte per DOM-Event `vt:card` (Vertrag in
  `src/components/ReportProblem.astro`). Lokal liefern `SPEECH_STUB=1`/`TRANSCRIBE_STUB=1` Stub-Transkript
  und Stub-Zusammenfassung; e2e: `BASE_URL=http://localhost:4321 node tests/e2e-report.mjs`.

## Lernmethode: FSRS

Gelernt wird immer mit **FSRS** (Standard in Anki, via `ts-fsrs`): modelliert die
Gedächtnisstabilität und fragt kurz vor dem Vergessen (Leitner und SuperMemo 2 gibt es nicht mehr;
Migration `0006` entfernt `kids.algorithm` und Kartenstände anderer Verfahren). Termine fallen auf den
Morgen des Tages; ein nicht gewusstes Wort kommt spätestens am nächsten Tag wieder.

Kinder sehen statt Zahlen vier **Stufen** (`dayLevel` in `src/lib/srs/days.ts`), gezählt in
**deutschen Kalendertagen**, nicht in einzelnen Antworten: *Noch nicht dran* (nie gefragt), *Wird
geübt* (zuletzt falsch oder nur am Kennenlern-Tag richtig), *Fast sicher* (zuletzt richtig, an einem
späteren Tag richtig), *Sitzt* (zuletzt richtig, an mindestens zwei späteren Tagen richtig). Eine
richtige Multiple-Choice-Antwort zählt dafür nicht. Gespeichert in `card_state.good_days` /
`last_good_day` (Migration `0018`). Dieselben Stufen zeigen Kind, Eltern-Seite, Test-Ampel und
`kid_progress`. Pro Kind gibt es ein Limit für neue Wörter pro Tag und Karten pro Runde.
## Abfragerichtung

Vor dem Start wählt das Kind die Richtung: **Gemischt** (Standard), **Deutsch → Französisch** oder
**Französisch → Deutsch** – nur was die Listen der Runde erlauben; die Wahl wird beim Kind gespeichert
(`kids.practice_direction`) und gilt dann genau so. „Gemischt“ ist hauptsächlich produktiv
(`src/lib/directions.ts`):

| Runde | Deutsch → Fremdsprache | Fremdsprache → Deutsch |
|---|---|---|
| schriftlich (Papier) | 100 % | – |
| mündlich | 70 % | 30 % Hören → Deutsch (das Wort wird vorgelesen, der Text erst beim Aufdecken gezeigt) |
| zusammen | etwa 85 % | etwa 15 % |

- Die Quote gilt **bei der Auswahl**, nicht nur bei der Reihenfolge: rezeptive Karten, die über die
  Quote hinaus fällig sind, warten (`pickByShare`, `receptiveSlots`). Produzieren ist schwerer, passt
  zum Schultest und baut rezeptives Wissen großteils mit auf (Schneider, Healy & Bourne 2002; Webb 2009);
  schriftlich übt es zugleich die Rechtschreibung.
- Ein **neues Wort** kommt zuerst einmal als **Kennenlernen**: Fremdwort mit Bedeutung sehen, hören,
  einmal abschreiben bzw. nachsprechen, **ohne Bewertung** (nichts wird gespeichert, es zählt nur als
  Aufgabe). Mindestens `INTRO_GAP` = 3 Karten später wird es produktiv abgefragt – das ist die erste
  echte FSRS-Antwort (Testeffekt: Roediger & Karpicke 2006).
- Testwörter werden in der Testrichtung gefragt.

### Erst erkennen, dann erinnern: Multiple Choice 🔘

Nach dem Kennenlernen wird ein neues Wort zuerst als **Multiple Choice** gefragt: das Wort und vier
große Knöpfe, einer davon richtig (richtig wird grün, eine falsche Wahl rot; in mündlichen Runden
kann jede Antwort per 🔊 vorgelesen werden). Erst wenn ein Wort **pro Richtung zweimal hintereinander**
im Multiple Choice richtig war (`MC_TO_GRADUATE`), wird es frei abgefragt (Papier bzw. sprechen). Eine
falsche MC-Antwort setzt die Serie zurück; Wiederholungen „Zum Schluss nochmal“ zählen nicht mit, und
jede freie Antwort (auch ältere) bedeutet: frei abfragen (`mcCards` in `src/lib/db.ts`). Probetests
vor einem Test sind immer frei.

- **Warum:** Erkennen ist leichter als Erinnern. Gestufte Schwierigkeit hält die ersten Abrufe
  erfolgreich, statt ein einmal gesehenes Wort gleich auf leerem Papier zu verlangen; Auswählen unter
  plausiblen Ablenkern ist trotzdem schon Abrufübung (Little, Bjork et al. 2012). Das freie Erinnern
  bleibt die „wünschenswerte Erschwernis“ (Bjork 1994), die Wörter wirklich festigt – deshalb ist MC nur
  der erste Schritt.
- **Bewertung für FSRS:** richtig im MC = **„hard“** (nur erkannt, nicht erinnert: kurzes Intervall,
  damit das Wort bald frei gefragt wird), falsch = **„again“**. In der Antworthistorie steht
  `style = 'mc'`.
- **Ablenker:** Claude (gleiches Modell wie sonst, `MODEL` in `src/lib/transcribe.ts`) schreibt beim
  Anlegen/Ändern eines Worts 3–5 falsche Antworten je Richtung – gleiche Wortart, ähnlich geschrieben
  oder klingend bzw. aus demselben Thema, nie ein Synonym. Das läuft in derselben Queue wie die
  Vorlese-Clips (`DistractorJob` in `src/lib/tts-queue.ts`) und wird in `vocab_distractors` gespeichert
  (Migration 0017; veraltet, sobald sich der Worttext ändert). Bestehende Wörter werden beim Üben
  nachgezogen (je Aufruf bis zu 100). Eltern können über MCP (`add_vocab`/`update_vocab`,
  `distractors`) eigene angeben. Solange keine da sind, dienen andere Wörter der Liste als Ablenker
  (gleicher Artikel, ähnliche Länge zuerst, nie ein Wort mit derselben Bedeutung).

## Vokabeltests 📅

Eltern tragen Tests für ein Kind unter `/eltern/verwalten` oder über Claude ein, Klassentests nur über Claude (`create_exam`: Name, Datum `JJJJ-MM-TT`, Liste und
Auswahl: ganze Liste, Wörter mit bestimmten **Tags**, einzelne Wörter, Kombinationen inkl.
`exclude_tags`, optional ein Nummernbereich und die Richtung). Tabellen `exams` und `exam_vocab`
(`migrations/0006_exams.sql`). Ist die Liste eine **Klassenliste**, wird es ein **Klassentest**
(`exams.class_id`, `migrations/0008_class_exams.sql`): er gilt nur für die Kinder (der Familien der
Klasse), die **seine Liste zugewiesen** haben (auch pausiert; `examForKidSql` in `src/lib/db.ts`), jedes
mit seinem eigenen Stand; ändern/löschen darf ihn jede Familie der Klasse. Eltern können einen Test für
ein einzelnes Kind **ausblenden** (`hide_exam` bzw. Schalter auf der Kind-Seite unter
`/eltern/verwalten/kind/<id>`, Tabelle `exam_hidden`, `migrations/0020_exam_hidden.sql`): dann zählt er für
dieses Kind nicht für Runden, Tagesplan, „Heute zu tun“ und Startseite. Mit
`family_only=true` (und `kid`) gilt er nur für ein Kind. Ist der Test vorbei und saß jedes Wort zuletzt,
gibt es das Abzeichen **Testheld**. Bis zum Testtag steht der Test oben auf der Startseite: Countdown
(„Test am Freitag – noch 3 Tage“), Wörter, wie viele sicher sitzen, Balken und ein Satz zur
Bereitschaft (auch nach jeder Test-Runde), dazu **Für den Test üben** (Testmischung, s. u.)
und **Probetest** (der Foto-Test, nur mit Testwörtern). Ohne Angabe ist die Testrichtung
**Deutsch → Fremdsprache** (`to_foreign`). Danach verschwindet er für das Kind; Eltern
und MCP sehen ihn weiter mit dem Stand am Testtag (Antworten bis zum Testtag mittags).

- **Bereitschaft** (`examReadiness` in `src/lib/exam.ts`): dieselben Stufen nach Tagen wie oben,
  aus den bewerteten Antworten (keine Wiederholungen innerhalb einer Runde). *Sicher* = zuletzt
  richtig und an zwei späteren Tagen als dem Kennenlern-Tag richtig; *fast sicher* = an einem
  späteren Tag; *am Lernen* = zuletzt falsch oder nur am Kennenlern-Tag richtig; *neu*. Auch die
  Rückmeldung im Browser nach einer Testrunde rechnet so (`withAnswer`). Daraus „Super vorbereitet!“,
  „Fast geschafft. Bei 5 Wörtern hakt es noch …“ (höchstens ein Viertel offen) oder „4 Wörter sitzen
  noch nicht. Bis Freitag sind es noch 3 Tage – übe am besten jeden Tag eine Runde.“
- **Testmischung** statt reiner Testrunden (`examWordsPerRound` in `src/lib/exam.ts`,
  `pickExamWords` in `src/lib/packages.ts`). Testwörter je Runde (von 10, bei anderer Rundengröße
  anteilig), der Rest ist der übrige Wortschatz – so staut sich nichts an:

  | Tage bis zum Test | Testwörter von 10 |
  |---|---|
  | mehr als 7 | 2 |
  | 4–7 | 5 |
  | 2–3 | 6 |
  | 1 (Vortag) | 7; die **schriftliche** Runde ist ein **Probetest auf Papier** mit allen Testwörtern |
  | Testtag | beide Aufgaben gelten als erledigt; freiwilliges **Aufwärmen** mit allen Testwörtern |
  | danach | 0 – die Wörter laufen normal über FSRS weiter |

  **Vorziehen:** Alle Testwörter sollen spätestens 3 Tage vor dem Test eingeführt sein
  (`examIntroPace`): die noch neuen Wörter werden auf die Tage bis dahin verteilt (bei vielen Wörtern
  kurz vorher entsprechend schneller) und gehen in der Runde vor. Sonst: fällige, dann neue, dann die am
  längsten nicht geübten; jedes höchstens
  einmal pro Runde (plus „Zum Schluss nochmal“). Gibt es weniger Testwörter, füllt der Wortschatz auf –
  eine Runde hat immer volle Größe. Am Testtag zählen die Aufgaben der Sprache auch für Tagesziel und
  Serie als erledigt (`kidExamDays`). Begründung: Cepeda et al. 2008 (Abstände 20–40 % der Zeit bis zum
  Test), Kornell 2009 (verteilt statt alles am Vorabend), Testeffekt für den Probetest.
- **Verdichtete Abstände**: Ein Wort eines anstehenden Tests ist spätestens nach der Hälfte der
  verbleibenden Tage wieder fällig (mindestens 1 Tag): bei 8 Tagen also nach 4, 2, 1, 1 Tagen –
  mehrmals vor dem Test. Das wird beim Lesen des Plans angewandt (`examDueAt`), nicht gespeichert; nach
  dem Test (oder wenn er gelöscht wird) gilt wieder der normale FSRS-Termin.

## Tags

Eine große Liste pro Fach (z. B. „Englisch – 5a“) lässt sich mit **Tags** unterteilen („Seite 5“,
„Unit 1 · 8“, „schwierig“; Tabelle `vocab_tags`, Groß-/Kleinschreibung egal). Tags setzen:
`add_vocab` (`tags` je Wort), `tag_vocab` (viele Wörter auf einmal, hinzufügen/entfernen),
`update_vocab`. Anzeigen: `list_tags`, `list_vocab` (optional nur ein Tag), Eltern-Listenseite mit
Tag-Filter (`?tag=`). Pakete können auf einen Tag beschränkt werden (`?tag=`).

## Datenmodell

Familie → Eltern (Zitadel-Accounts), Kinder (ohne eigenen Login), Vokabellisten (mit Sprache, z. B.
`en`, `fr`, `la`). Eine Liste wird Kindern mit einer Richtung zugewiesen; der Lernstand liegt je
Kind × Wort × Richtung. Datenbank ist **Cloudflare D1** (SQLite) – relational passt hier besser als KV.
Schema: `migrations/`.

Elternbereich: `/eltern` zeigt Ampel, Lernstand, Listen und Tests (lesend). Unter **`/eltern/verwalten`**
pflegen Eltern ohne Claude-Abo alles Wichtige im Browser (mobil zuerst, reine HTML-Formulare):

- **Kinder** anlegen (Name, Bild, Farbe), bearbeiten (auch Aufgaben pro Runde, Wochenziel), löschen
  (Bestätigungsseite mit allem, was verloren geht); Kind einer Klasse zuordnen oder herausnehmen
  (optional mit allen Listen der Klasse).
- **Zuweisungen**: eigene und Klassenlisten einem Kind zuweisen, Richtung ändern, pausieren, entfernen.
- **Listen und Wörter**: Liste anlegen (Sprache; Klasse oder nur Familie – Standard wie `create_list`),
  umbenennen, löschen (Bestätigung), in eine Klasse verschieben, als eigene Kopie anlegen; Wörter
  einzeln (Fremdwort, Deutsch, Beispiel, Tags) oder viele auf einmal einfügen (ein Paar pro Zeile,
  getrennt durch Tab, `;`, `=` oder ` – `), Wort ändern (inkl. Hinweis, Tags) und löschen (Bestätigung).
- **Vokabeltests** eintragen (Liste, Datum, ganze Klasse oder ein Kind, Wörter: alle, Tags, Bereich oder
  angekreuzt; Richtung Standard Deutsch → Fremdsprache), ändern, löschen (Bestätigung).
- **Zweites Elternteil** per E-Mail einladen (`/eltern/familie`, wie `invite_parent`).

Nur über Claude (MCP): Wörter aus einem Foto übernehmen, Ablenker für Multiple Choice selbst vorgeben,
Tags für viele Wörter auf einmal (`tag_vocab`), Einladungslinks, Problemmeldungen, Tagesziel und
Konjugation (experimentell).

Technik: Jede Seite postet an sich selbst; `src/lib/eltern-forms.ts` prüft die Eingaben und ruft
dieselben Funktionen wie die MCP-Tools – was mehr als ein db-Aufruf ist (Klassen-Standard,
Rechteprüfung, Vorlese- und Ablenker-Jobs in der Queue), liegt in `src/lib/manage.ts` und wird von
beiden benutzt. Familien- und Klassenrechte prüfen die db-Funktionen. CSRF: Die Middleware lehnt
Cross-Site-POSTs ab (`Origin`/`Sec-Fetch-Site`), das Session-Cookie ist `SameSite=Lax`; Löschen braucht
`confirm=ja`, das nur die Bestätigungsseiten senden. Nach dem Speichern: Redirect (303) mit kurzer
Meldung (Cookie `vt_flash`). Tests: `tests/eltern-forms.test.ts`.

Außerdem wird vom Web aus geschrieben, was die Kinder beim Lernen antworten
(`POST /api/review`, Rundenende `POST /api/rounds`; `/api/speech` und `/api/audio` schreiben nichts in D1) und im Test (`POST /k/<kind>/test`, `/api/tests/<id>/read|finish`), sowie An- und Abmelden.
(`POST /api/review`) und im Test (`POST /k/<kind>/test`, `/api/tests/<id>/read|finish`), An- und Abmelden,
das Annehmen eines Einladungslinks und das Zuordnen eigener Kinder zur Klasse auf dessen Willkommensseite
(siehe „Klassen“).

## Klassen und geteilte Listen 🎒

Familien einer Schulklasse (oder Gruppe, z. B. „5a Englisch Gruppe A (Herr Kunschke)“) teilen sich die
Vokabellisten: eine Familie tippt die Unit ab, alle Kinder der Klasse lernen sie. Schema:
`migrations/0007_classes.sql`, Logik: `src/lib/classes.ts`, `src/lib/invites.ts`.

- **Klasse** (`classes`): Name, optional Schule. Mitglieder sind *Familien* (`class_members`, Rolle
  `admin` oder `member`); die anlegende Familie ist Admin. Kinder werden einzeln zugeordnet
  (`class_kids`), Geschwister können in verschiedenen Klassen sein.
- **Besitzer einer Liste**: `lists.class_id` leer → Liste der Familie `family_id` (privat, wie bisher;
  bestehende Listen bleiben unverändert). `class_id` gesetzt → die Liste gehört der Klasse,
  `family_id` ist die Familie, die sie angelegt hat. Dasselbe Muster (`family_id` + `class_id`,
  `visibleToFamilySql`, `canModifyOwned` in `src/lib/db.ts`) gilt auch für Klassentests.
- **Standard Klasse**: Schulfach-Listen gehören in die Klasse. Ist die Familie in genau einer Klasse,
  legt `create_list` die Liste dort an; bei mehreren muss `class` angegeben werden; `family_only=true`
  macht sie privat. `share_list` verschiebt eine bestehende Familienliste in eine Klasse – Liste und
  Wörter behalten ihre IDs, Zuweisungen und Lernstand aller Kinder bleiben. `copy_list` kopiert eine
  Klassenliste als private Liste in die Familie (ohne Lernstand).
- **Rechte**: Jede Mitgliedsfamilie sieht die Klassenlisten, legt neue an, ergänzt Wörter und weist sie
  eigenen Kindern zu. Ändern/Löschen einer Klassenliste, ihrer Wörter und der Klassentests: **jede
  Familie der Klasse** (keine Admin-Ebene; nachvollziehbar über das Änderungsprotokoll, s. u.). Klasse umbenennen und Klassen-Einladungen: nur Admins. Verlässt die letzte
  Admin-Familie die Klasse, wird die am längsten dabei seiende Familie Admin; verlässt die letzte
  Familie, wird die Klasse samt Listen gelöscht.
- **Datenschutz**: Lernstand, Tests und Zuweisungen bleiben pro Kind/Familie. Andere Familien sehen von
  einer Klasse nur die *Anzahl* der Familien und Kinder – keine Familiennamen, keine Kindernamen, nicht
  wer eine Liste angelegt hat („von euch“ nur bei den eigenen). Auf der Listenseite stehen nur die
  eigenen Kinder. Ausnahme: das Änderungsprotokoll nennt bei Änderungen an Klassenlisten, ihren Wörtern
  und Klassentests, wer (Name/E-Mail) sie gemacht hat.

### Änderungsprotokoll (Audit-Trail) 📜

Jede Änderung durch Eltern – über MCP oder den Elternbereich – landet in `audit_log`
(`migrations/0019_audit_log.sql`, `src/lib/audit.ts`; geschrieben in `src/lib/manage.ts` und den
MCP-Tools): Zeitpunkt, wer (User-ID, Name, E-Mail), Familie, Weg (`mcp`/`web`), Aktion (`create_list`,
`add_vocab`, `update_vocab`, `delete_vocab`, `tag_vocab`, `create_exam`, `update_exam`, `delete_exam`,
`hide_exam`/`show_exam`, `assign_list`, `pause_list`, `create_kid`, `update_kid`, `delete_kid`,
`share_list`, `copy_list`, Klassen, Einladungen, Verbformen …), Ziel (Typ + ID + Name), bei Klasseninhalten
die Klasse, und eine kurze JSON-Zusammenfassung (bei Änderungen vorher/nachher). Das Üben der Kinder wird
nicht protokolliert. Keine Fremdschlüssel: Einträge überleben das Gelöschte.

Lesen **nur für App-Admins** (`ADMIN_EMAILS` in `wrangler.jsonc`, kommagetrennt; Fallback
`REPORT_ADMIN_EMAILS`; `src/lib/admin.ts`) per MCP-Tool `audit_log`: das ganze Protokoll aller Familien
und Klassen, jede Zeile mit Familie (Name + ID). Filter `family`, `class` (Name oder ID), `list`, `exam`,
`kid` (Name in der gefilterten bzw. eigenen Familie, sonst ID), `actor`, `since`, `limit`; Standard: die
letzten 50. Für alle anderen Eltern ist das Tool nicht vorhanden. Protokolliert wird trotzdem für alle.

### Klassen aus dem Schul-Login (Zitadel) 🏫

Klassen werden **außerhalb der App in Zitadel** (`id.fws-maschsee-test.de`, Org „FWS Maschsee“)
verwaltet: jede Schulklasse ist ein Zitadel-Projekt `klasse-<name>` (z. B. `klasse-wiesen`) mit den
Rollen `mitglied` und `admin`; Eltern bekommen dort eine Berechtigung (User Grant) auf das Projekt.
Die App spiegelt das (`src/lib/class-sync.ts`, Migration `0012_zitadel_classes.sql`):

- **Wann:** bei jedem Login (`/auth/callback`), sonst höchstens alle ~15 min pro Person bei
  angemeldeten Anfragen und MCP-Aufrufen (`users.classes_synced_at`), sofort mit dem MCP-Tool
  `sync_classes`.
- **Wie:** `POST {OIDC_ISSUER}/management/v1/users/grants/_search` mit der Zitadel-User-ID (= OIDC
  `sub`), `Authorization: Bearer $ZITADEL_SYNC_TOKEN`, `x-zitadel-orgid: $ZITADEL_ORG_ID`. Es zählen
  aktive Grants auf Projekten mit dem Präfix `ZITADEL_CLASS_PROJECT_PREFIX` (`klasse-`).
- **Spiegel:** pro Projekt eine Klasse mit `classes.idp_project_id` (Name aus dem Projektnamen:
  `klasse-wiesen` → „Klasse Wiesen“; ein Projektname mit Leerzeichen/Großbuchstaben bleibt wie er ist;
  Umbenennungen werden übernommen). Die Grants jeder Person liegen in `user_class_grants`. Eine Familie
  ist Mitglied, solange *irgendein* Elternteil einen Grant hat (Admin, wenn eines die Rolle `admin` hat).
  Fällt der letzte Grant weg, verlässt die Familie die Klasse wie bei `leave_class` (Kinder raus,
  Klassenlisten nicht mehr zugewiesen, Lernstand bleibt); die Klasse selbst bleibt.
- **Manuelle Klassen** (`idp_project_id IS NULL`, vor dem Sync angelegt) fasst der Sync nie an.
- **Fehler:** Ist Zitadel nicht erreichbar, bleibt alles wie es ist (Warnung im Log, der Token wird nie
  geloggt); der Login wird nie blockiert.
- **In der App:** Ist der Sync eingerichtet (Secret gesetzt), gibt es kein `create_class`, keine
  Klassen-Einladungslinks und kein `leave_class`/Umbenennen für synchronisierte Klassen („Klassen werden
  im Schul-Login (Zitadel) verwaltet.“). Familien-Einladungen bleiben. Welches Kind in welcher Klasse
  ist, wählen die Eltern weiter mit `add_kid_to_class`. `list_classes` markiert synchronisierte
  Klassen mit „aus dem Schul-Login (Zitadel)“.
- **Einrichtung:** Service-User in Zitadel mit `ORG_OWNER_VIEWER` (nur lesend), PAT als Secret:
  `npx wrangler secret put ZITADEL_SYNC_TOKEN`. Ohne Secret (lokal, Previews) ist der Sync aus und
  Klassen funktionieren wie oben beschrieben.

### Einladungslinks

`create_invite` erzeugt `https://…/einladung/<token>`: `kind=family` (die Person wird Elternteil der
Familie; jedes Elternteil darf das) oder `kind=class` (die Familie der Person tritt der Klasse bei; nur
Admins). Token: 24 zufällige Bytes, gespeichert nur als SHA-256 (`invite_links`), standardmäßig 30
Tage gültig (`expires_in_days`, 0 = unbegrenzt), optional `max_uses`, widerrufbar (`list_invites`,
`revoke_invite`). Der Link wird nur beim Erstellen angezeigt.

Ablauf: Wer nicht angemeldet ist, wird zum Login geschickt; das Token wartet in einem Cookie
(`vt_invite`, 1 h) und `next` zeigt zurück auf den Link. Nach dem Zitadel-Login wird die Einladung
angewendet. Bei einer Familien-Einladung wird die beim ersten Login automatisch angelegte, noch leere
Familie (nur dieses Elternteil, keine Kinder, keine eigenen Listen) gelöscht; ihre Klassen-Mitgliedschaften
wandern mit. Hat die Person schon Kinder oder Listen, wechselt sie nicht automatisch. Erneutes Öffnen
ändert nichts und zählt nicht als Nutzung. Die E-Mail-Einladungen von `invite_parent` funktionieren
weiter wie bisher.

Auf der Willkommensseite einer Klassen-Einladung gibt es zusätzlich das Formular „Ordne dein Kind der
Klasse zu“ (optional mit „alle Listen der Klasse zuweisen“); es macht dasselbe wie das Tool
`add_kid_to_class`. Kinder anlegen und alles Weitere: `/eltern/verwalten`.

## KI / MCP

`https://vokabeltrainer.fws-maschsee-test.de/mcp` ist ein MCP-Server (Streamable HTTP, offizielles
`@modelcontextprotocol/sdk`, zustandslos). Davor sitzt Cloudflares
[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)
(`src/worker.ts` umhüllt Astro): Discovery, Dynamic Client Registration, Client ID Metadata Documents,
PKCE, Token-Endpoint mit Refresh-Token-Rotation und Widerruf. Tokens liegen nur gehasht in KV
(`OAUTH_KV`). Die Zustimmungsseite `/oauth/authorize` gehört der App und setzt den normalen Login über
`id.fws-maschsee-test.de` voraus – Zitadel selbst kann kein DCR, deshalb gibt die App die MCP-Tokens aus.

In Claude: *Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen* → URL eintragen.
Dann z. B.: „Hier ist ein Foto von Unit 4 – lege die Liste an und weise sie Mia zu.“

Tools: `overview`, `create_kid`, `update_kid`, `delete_kid`, `create_list`, `update_list`, `delete_list`,
`add_vocab`, `list_vocab`, `update_vocab` (beide optional mit MC-Ablenkern `distractors`), `delete_vocab`, `tag_vocab`, `list_tags`, `assign_list`,
`pause_list`, `unassign_list`, `create_exam`, `update_exam`, `delete_exam`, `list_exams`, `hide_exam`
(Test für ein Kind aus-/einblenden), `kid_progress` (Stufen, „Heute zu tun“, letzte 7 Tage, Tests),
`invite_parent`, `audit_log` (nur App-Admins: wer hat wann was geändert, s. „Änderungsprotokoll“). Löschende Tools liefern ohne `confirm=true` nur eine Vorschau.

## Als App installieren 📲

Der Vokabeltrainer ist eine PWA: einmal installiert startet er wie eine App, ohne Browserleiste.

- **Android / Chrome / Edge:** Auf der Kinder- oder Elternseite unten **„App installieren“** antippen
  (erscheint, sobald der Browser die Installation anbietet), sonst Browsermenü → *App installieren*.
- **iPad / iPhone (Safari):** **Teilen** ⬆️ → **„Zum Home-Bildschirm“** (die App zeigt den Hinweis
  beim Tippen auf „App installieren“).

Offline: Ein Service Worker (`src/pwa/sw.ts`, Regeln in `src/pwa/rules.ts`, gebaut zu `/sw.js` durch
`src/pwa/integration.ts`) hält die App-Dateien vor und merkt sich besuchte Seiten. Eine angefangene
Lernrunde lässt sich ohne Netz zu Ende spielen; die Antworten warten im Postausgang des Browsers und
werden geschickt, sobald wieder Netz da ist. Unbekannte Seiten zeigen offline „Du bist offline …“.
Anmeldung, OAuth, `/mcp` und die API laufen nie über den Cache; beim Abmelden werden die gemerkten
Seiten gelöscht. Nach einem Deploy erscheint oben **„Neue Version – neu laden“**. Icons neu erzeugen:
`node scripts/gen-icons.mjs`.
`add_vocab`, `list_vocab`, `update_vocab`, `delete_vocab`, `assign_list`, `pause_list`, `unassign_list`,
`kid_progress`, `invite_parent`; Klassen: `create_class`, `update_class`, `list_classes`,
`add_kid_to_class`, `remove_kid_from_class`, `leave_class`, `share_list`, `copy_list`, `create_invite`,
`list_invites`, `revoke_invite`, `sync_classes` (`create_list` hat `class`/`family_only`, `overview` zeigt die Klassen).
Löschende Tools liefern ohne `confirm=true` nur eine Vorschau.

## Betrieb

| | |
|---|---|
| Domain | `vokabeltrainer.fws-maschsee-test.de` (Custom Domain des Workers `vokabeltrainer`, Account „Levins Projekte“; die alte Domain `vokabeltrainer.levinkeller.de` ist abgeschaltet) |
| Datenbank | D1 `vokabeltrainer` (`64aafd3e-…`), Migrationen in `migrations/`, laufen bei jedem Deploy |
| OAuth-Speicher | KV `vokabeltrainer-oauth` (`OAUTH_KV`) |
| Audio | R2 `vokabeltrainer-audio` (`AUDIO`), Queue `vokabeltrainer-tts` (+ `-dlq`), Azure Speech `vokabeltrainer-speech` |
| Login | Zitadel `id.fws-maschsee-test.de` (Org „FWS Maschsee“), Projekt `Vokabeltrainer`, App `vokabeltrainer-web` (Code-Flow, Client-Secret **und** PKCE) |
| Secrets | `OIDC_CLIENT_SECRET`, `ANTHROPIC_API_KEY`, `AZURE_SPEECH_KEY` (Worker-Secrets). Der Schlüssel für Session-Cookies erzeugt die App selbst und legt ihn in D1 ab (`app_secrets`). |
| Deploy | Cloudflare Workers Builds aus `main`: Build `npm run build`, Deploy `npm run deploy` |
| Previews | Jeder andere Branch: `npm run deploy:preview` → `wrangler preview`, eigene D1 `vokabeltrainer-preview` und KV `vokabeltrainer-preview-oauth`, mit Demodaten |

### Vorschauen (Preview-Deployments)

Branches außer `main` werden als Preview des Workers ausgerollt
(`https://<branch>-vokabeltrainer.post-505.workers.dev`, `/` im Branchnamen wird `-`).
Sie berühren keine Produktionsdaten:

- Der `previews`-Block in `wrangler.jsonc` bindet `DB` an die D1
  `vokabeltrainer-preview`, `OAUTH_KV` an die KV `vokabeltrainer-preview-oauth` und
  `AUDIO` an den R2-Bucket `vokabeltrainer-audio-preview` und setzt `PREVIEW=1` (Vars
  und Bindings werden nicht von oben geerbt). Previews haben keine Secrets: Mündlich
  zeigt „nicht eingerichtet“, Vorlesen nimmt die Browserstimme, Fotos lesen geht nicht.
  Keine Queue: `wrangler preview` bindet nur Producer, keine Consumer – ohne
  `TTS_QUEUE` wird schlicht nichts vorab erzeugt.
- `npm run deploy:preview` wendet die Migrationen auf die Preview-DB an
  (über `scripts/preview-db.wrangler.jsonc`, das nur diese DB kennt), spielt
  `scripts/seed-preview.sql` ein (idempotent: Familie Demo, Mia 🦊 und Ben 🐼,
  Listen Englisch Unit 1 und Französisch, etwas Lernfortschritt) und ruft
  `wrangler preview` auf. Alle Previews teilen sich diese eine Demo-DB.
- Login: Zitadel kennt die wechselnden Preview-Hostnamen nicht. Deshalb bietet
  `/login` dort nur den Demo-Login (`/auth/dev-login`) an; er meldet als
  Test-Elternteil (`dev-parent`) in der Demo-Familie an. Erlaubt nur mit
  `PREVIEW=1` auf `*.workers.dev` (lokal: `DEV_LOGIN=1` auf localhost), also nie
  in Produktion.
- `preview_urls: true` in `wrangler.jsonc` schaltet die workers.dev-URLs der
  Previews frei; das wird mit dem nächsten Produktions-Deploy wirksam
  (`workers_dev` bleibt aus).

Einstellungen in Cloudflare (Worker `vokabeltrainer` → Settings → Build):

| | |
|---|---|
| Build command | `npm run build` |
| Deploy command (Produktion, `main`) | `npm run deploy` |
| Non-production branch deploy command | `npm run deploy:preview` |
| Builds for non-production branches | an |

Optional `ALLOWED_EMAILS` (kommagetrennt) setzen, um den Login auf bestimmte Konten zu beschränken.

## Entwicklung

```bash
cp .dev.vars.example .dev.vars
```
```bash
npm install && npm run dev
```
Mit `SPEECH_STUB=1` in `.dev.vars` (nur auf localhost wirksam) ersetzen Stubs Azure (Erkennung „hört“
die Lösung, Vorlesen liefert ein stilles WAV) und den Claude-Kommentar; die e2e-Tests wählen per
`&stub=weak|yellow|wrong|silent` die anderen Fälle (Wort-Bewertungen bis auf Phoneme) und nutzen Chromiums Fake-Mikrofon. Ein optionaler
Live-Test gegen Azure: `AZURE_SPEECH_KEY=… AZURE_LIVE_WAV=clip.wav npx vitest run tests/azure-live.test.ts`.

Lokal gibt es unter `/login` einen Test-Login (nur mit `DEV_LOGIN=1` und nur auf localhost). Mit `npx wrangler d1 execute DB --local --file scripts/seed-preview.sql` bekommt er dieselben Demodaten wie die Previews.

```bash
npm test
```
```bash
BASE_URL=http://localhost:4321 npm run e2e
```
`tests/e2e.mjs` prüft auch das Freigeben des Mikrofons (`window.__vtMic()`) und das Layout der
Lernseite auf iPhone SE (375 × 667), iPhone 14 und iPad: kein Scrollen der Seite, Knöpfe im Bild.

**Migrationen:** `0001`, `0002` (in Produktion angewandt), `0005_gamification` (Punkte, `rounds`),
`0006_exams` (Tests, Tags, nur noch FSRS, `rounds` um Sprache/Art erweitert, `reviews.style`,
`kids.practice_direction`), `0007_classes`, `0008_class_exams`, …, `0014_round_size` (Rundengröße 20 und mehr → 10). `0003`/`0004` gibt es nicht (frühere
Zweige).

## App-Gefühl

Seitenwechsel laufen ohne Neuladen über Astros **ClientRouter** (View Transitions): vorwärts
schiebt die neue Seite von rechts herein, „Zurück“/✕ von links, sonst Überblenden; das Emoji des
Kindes wandert von der Auswahl auf seine Seite. Browser ohne View-Transitions-API (ältere iPads)
tauschen die Seite einfach aus (`fallback="swap"`), bei „weniger Bewegung“ gibt es keine Animation.
Skripte laufen über `onPage` (`src/scripts/page.ts`) bei jedem `astro:page-load` und räumen bei
`astro:before-swap` auf (keine doppelten Listener). Dazu: Knöpfe mit Druck-Feedback, ohne
Textauswahl und Doppeltipp-Zoom, Karten-Einblenden, Abhaken-Animation, Konfetti bei Abzeichen,
kurzes Vibrieren (`navigator.vibrate`, wo es das gibt), Safe-Area-Ränder. Die Lernseite füllt genau
den Bildschirm (`100dvh`, Rückfall `100vh`): Kopf, Karte in der Mitte, Knöpfe unten; nur der
Rückmeldebereich scrollt.
PWA-Checks (Service Worker braucht den Build):
```bash
npm run build && npx wrangler d1 migrations apply DB --local
npx wrangler dev -c dist/server/wrangler.json --port 4601 --local-upstream localhost:4601 --persist-to .wrangler/state
BASE_URL=http://localhost:4601 node tests/e2e-pwa.mjs   # optional: PWA_SW_FILE=dist/client/sw.js testet den Update-Banner
```

Stack: Astro 7 (SSR) auf Cloudflare Workers via `@astrojs/cloudflare`, D1, KV, TypeScript, ohne UI-Framework.
