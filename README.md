# Vokabeltrainer

Vokabeltrainer für die Kinder, gebaut fürs Tablet. Ein Elternteil meldet sich einmal über
`id.fws-maschsee-test.de` (Zitadel der Freien Waldorfschule Hannover-Maschsee) an, danach tippen die Kinder ihr Profil an und lernen:

Abgefragt wird **immer Deutsch → Fremdsprache** (wie im Schultest; Verben üben bleibt, wie es ist).
Wörter, die im **alten Ablauf** gelernt wurden (richtige Antworten der Gegenrichtung, Übungsantworten,
Kartenstände mit Wiederholungen von vor Multiple Choice), gelten als **bekannt** (`knownWords`). Es gibt drei Übungsarten:

**🧩 Neue Wörter (Multiple Choice)**
1. Ein neues Wort kommt zuerst als **Kennenlernen** (deutsches Wort, Fremdwort, vorgelesen; ohne
   Bewertung, keine Aufgabe).
2. Ein paar Karten später: das deutsche Wort und **vier Knöpfe** in der Fremdsprache, einer richtig.
   Nach **zwei richtigen MC-Antworten in Folge** gilt das Wort als **bekannt** (`MC_TO_GRADUATE`) und
   wird ab dann frei abgefragt – mündlich und im schriftlichen Test.

**🎤 Mündlich** (bekannte Wörter zuerst, Spracherkennung prüft)
1. Vor der ersten Karte tippt das Kind **„Los geht's“** – dieser Tipp öffnet das Mikrofon (iPad-Safari
   braucht dafür eine Berührung). Der Mikrofon-Stream bleibt für die Runde offen; bei jeder neuen Karte
   hört die App sofort zu (roter Punkt, Pegel), das Kind sagt die Lösung und tippt **✅ Prüfen**
   (behalten wird ab kurz vor dem ersten Laut, höchstens 9 s).
2. Die Aufnahme geht als 16-kHz-WAV an den Server, der sie an **Azure AI Speech** weiterreicht. Zwei
   Anfragen laufen parallel: eine reine Erkennung entscheidet, *was* gesagt wurde (dieselben Regeln wie
   beim Test, s. „Bewertung“), eine **Aussprachebewertung** (Pronunciation Assessment, Referenz =
   Lösung, Granularität Phonem) sagt, *wie gut*. Getrennt, weil die Referenz die Erkennung verbiegt.
   Scheitert eine der beiden, sieht das Kind einen Fehler (kein Ergebnis ohne Aussprachewerte).
3. **Richtig und gut ausgesprochen**: „✅ Richtig!“ für ≈ 1,5 s, dann kommt die nächste Karte von selbst.
4. **Sonst** wartet die App: ✅ Richtig / 🤏 Fast richtig (mit Hinweis) / ❌ Nicht ganz, was verstanden
   wurde, die Lösung und das **Aussprache-Feld** (Ampel, Wörter farbig nach `AccuracyScore`) plus ein
   **Tipp von Claude** (Haiku 5.5; klappt der Aufruf nicht, steht dort „Der Tipp hat gerade nicht
   geklappt, bitte später noch mal.“). „War doch richtig“ / „War doch falsch“ korrigiert einen Hörfehler, **Weiter**.
5. 🗣️ **Nochmal sprechen** bewertet nur die Aussprache (kein Einfluss auf den Lernplan). 🤷 **Weiß ich
   nicht** zeigt die Lösung (zählt als falsch).
6. **Kein Selbstprüfen mehr:** nichts verstanden → noch mal sagen oder **Überspringen** (das Wort zählt
   nicht). Mikrofon verweigert/nicht vorhanden oder Dienst nicht eingerichtet → die Runde wird mit einer
   Anleitung („So erlaubst du das Mikrofon“) gesperrt, die Aufgabe bleibt offen – nie wird eine
   mündliche Runde stillschweigend als etwas anderes gebucht. Sprachen ohne Spracherkennung (Latein)
   haben keine mündliche Aufgabe. Auf der Startseite prüft die App vorab (Permissions-API,
   `src/scripts/devices.ts`) und graut die Aufgabe mit Hinweis aus.
7. **Mikrofon freigeben:** am Rundenende, beim Verlassen der Seite, bei `pagehide`/`beforeunload` und
   wenn die Seite verdeckt wird; zurück auf der Seite hört die App erst nach einem Tipp wieder zu
   (`src/scripts/recorder.ts`, Debug-Hook `window.__vtMic()`).

**✏️ Schriftlicher Test** (Standard, siehe unten): 10 bekannte Wörter auf einem Bildschirm, auf Papier
schreiben, **ein Foto**, die App bewertet.

Jede Antwort speichert, **wie** sie gegeben wurde (`reviews.style`: `mc`, `oral`, `photo`; `written`
nur bei älteren, selbst bewerteten Antworten).

**Eine Runde ist begrenzt durch Aufwand, nicht durch Erfolg:** feste Aufgaben (Standard 10, wählbar
10 / 15 / 20) und höchstens etwa 6 Minuten **sichtbare** Zeit (ist die Seite verdeckt, läuft die Uhr
nicht). Kennenlern-Karten sind keine Aufgaben. Danach **„Zum Schluss nochmal“**: die falsch
beantworteten Wörter je genau einmal (höchstens 5), nur als Übung. Eine Runde **zählt** (Aufgabe
abgehakt, Punkte) erst, wenn mindestens **die Hälfte der Aufgaben** beantwortet ist
(`MIN_ANSWERED_SHARE`); sonst bleibt die Aufgabe offen. Eine offline gespielte Runde zählt für den
Tag, an dem sie gespielt wurde (`startedAt` + Dauer, auf Plausibilität geprüft: höchstens 7 Tage alt,
höchstens 2 Stunden lang; `roundFinishedAt` in `src/lib/gamification/store.ts`).

**Punkte** gibt es nur für Antworten, die die App geprüft hat (MC, Spracherkennung, Foto):
richtig 10, fast richtig 5, falsch 2. Ältere selbst bewertete Antworten (`style = 'written'`) bringen
unabhängig von der Bewertung 2 Punkte (Trigger `reviews_points`, `migrations/0021_day_snapshots.sql`).

## Bewertung: richtig, fast richtig, falsch

Eine Regel für gesprochene und geschriebene Antworten (`src/lib/match.ts`, angelehnt an phase6,
Duolingo und Quizlet):

- **richtig** – genau so (Groß-/Kleinschreibung und Satzzeichen egal).
- **fast richtig** – ein kleiner Tippfehler (bis 3 Buchstaben keiner, bis 7 einer, sonst zwei), fehlende
  oder falsche Akzente, oder der Artikel fehlt. Die richtige Schreibweise und der Grund werden
  gezeigt; für FSRS ist es **„Hard“**, für die Stufen zählt es als richtig.
- **falsch** – ein **falscher Artikel** („le maison“), ein **anderes echtes Wort** („mouse“ statt
  „house“: die Foto-Lesung meldet `real_word`, andere Wörter des Tests zählen auch als echte Wörter;
  gesprochen gibt es nur bei Wörtern ab 10 Buchstaben einen Buchstaben Spielraum), alles andere.
- Englische Artikel und „to“ sind optional. Vokabeln, die nur aus einem Artikel oder Funktionswort
  bestehen („à“, „le“, „the“), werden wörtlich verglichen.
- Trennzeichen in der Lösung: `;` und `/` trennen **Alternativen** (eine genügt), `,` trennt **Teile, die
  alle verlangt sind** („to go, went, gone“ – in beliebiger Reihenfolge).

## Heute zu tun, Runden und Tagesbilanz

Die Startseite des Kindes zeigt oben groß **„Heute zu tun“**, je Sprache **immer dieselben Aufgaben**
(`src/lib/plan.ts`). Sie werden **live berechnet**, wenn die Seite aufgeht (`kidTodos` in
`src/lib/db.ts`) – nachts wird nichts vorgeplant:

- 🧩 **neue Wörter** (Multiple Choice); gibt es nichts Neues oder Unsicheres, werden bekannte Wörter
  geübt,
- ✏️ **ein schriftlicher Test**,
- 🎤 **eine mündliche Runde** (nur Sprachen mit Azure-Stimme).

Jede Sprache mit zugewiesenen Listen bekommt **jeden Tag alle drei** – nie ausgelassen, auch nicht mit
wenigen bekannten Wörtern. Jede Runde hat die **volle Wortzahl** (Rundengröße, Test 10 Wörter): fehlen
bekannte Wörter für Test/mündlich, wird mit zuletzt geübten, dann mit neuen Wörtern der Listen aufgefüllt
(neue Wörter werden mündlich zuerst „kennengelernt“); fehlen neue Wörter für Multiple Choice, mit schon
geübten (als Übung), dann mit weiteren neuen. Weniger nur, wenn die Sprache insgesamt weniger Wörter hat – das Tageslimit für neue Wörter macht eine Runde nie kürzer.
Es gibt kein „fertig für heute“. Nichts türmt sich auf: nach einem ausgelassenen Tag stehen einfach wieder die heutigen
Aufgaben da. Am **Testtag** einer Sprache sind ihre Aufgaben freiwillig. Abgehakt wird eine Aufgabe,
sobald heute eine zählende Runde in dieser Sprache und Art fertig wurde (`POST /api/rounds`, Tabelle
`rounds`; der Test bucht sich selbst beim „Fertig“).

**Runden entstehen beim Antippen** – oder schon vorher, wenn die Kinderseite online aufgeht und „Heute zu
tun“ für unterwegs lädt (s. „Offline-Modus“) – (Tabelle `task_rounds`, Migration `0023`): Erst dann werden die
Wörter gewählt und die Runde mit ihren Karten (Inhalte kopiert) gespeichert. Jede Antwort zählt sofort
einzeln (wie bisher) und schickt den Stand der Runde mit (`saveRoundProgress`); die Aufgabe zeigt dann
„angefangen · 3 von 10“ und „Weiter ▶“, und ein Neuladen oder späteres Antippen **am selben Tag** macht
genau dort weiter. Eine nicht beendete Runde verfällt am Tagesende (wie bei Duolingo/Anki: die Antworten
zählen, die angebrochene Lektion wird nicht fortgesetzt). Sind alle Karten durch, aber die Runde wurde nie
gemeldet (z. B. Abbruch bei „Zum Schluss nochmal“), wird sie beim nächsten Antippen aus dem gespeicherten
Stand gebucht. Der schriftliche Test ist schon eine gespeicherte Runde (Tabelle `tests`): ein offener
Test des Tages wird fortgesetzt (`todaysTest`). Nur Aufgaben-Runden werden gespeichert; freie Runden
(„Weiter üben“, mit `n=`, Liste oder Tag) entstehen wie bisher bei jedem Aufruf neu.

Runden (`src/lib/packages.ts`, `buildPackage` in `src/lib/db.ts`) haben immer **eine Sprache**:

- **Multiple Choice:** die jetzt fälligen Testwörter (über die Tage bis 3 Tage vor dem Test verteilt,
  `examIntros` in `src/lib/day-record.ts`), dann neue Wörter (höchstens `NEW_WORDS_PER_ROUND` = 5 je
  Runde und `daily_new_limit` = 10 je Tag und Sprache, reihum aus den Listen, die zuletzt zugewiesene
  zuerst), Wörter in der MC-Phase, aufgefüllt mit bekannten Wörtern (als Übung, ohne Wirkung auf FSRS),
  zuletzt mit weiteren neuen Wörtern – auch über das Tageslimit hinaus, die Runde ist immer voll.
- **Mündlich / Test:** bekannte Wörter – fällige zuerst, dann eine gewichtete Zufallsauswahl (wacklige
  und lange nicht gesehene öfter, Wörter von heute zuletzt); zu wenige: aufgefüllt mit zuletzt geübten,
  dann neuen Wörtern; jedes Wort höchstens einmal.
- **Vor einem Test** (7 Tage) dominieren die Testwörter die Runden, bis sie sitzen; die Wörter aller
  anstehenden Tests einer Sprache werden gemischt (s. Vokabeltests).

Daneben gibt es je Sprache eine Abkürzung „Englisch üben“, am Rundenende „Weiter üben“ und unten
„stell dir selbst eine Runde zusammen“ (Sprache, Liste, Art, 10 / 15 / 20). URL:
`/k/<kind>/lernen?modus=mc|muendlich&n=…&list=…|lang=…|tag=…`; `modus=schriftlich` führt zum Test.

**Eine Regel für Antworten** (`recordReview`): jede bewertete erste Antwort eines Worts in einer Runde
ist eine FSRS-Wiederholung mit der echten verstrichenen Zeit; am Kennenlern-Tag nur ein Lernschritt.
MC-Antworten auf schon bekannte Wörter und „Zum Schluss nochmal“ sind Übung (`practice`).

**Englisch und Französisch sind getrennte Welten:** alles wird je Sprache berechnet.

**Tagesbilanz** (`src/lib/day-record.ts`, Tabelle `day_records`, Migration `0023`): Für jedes Kind und
jeden deutschen Kalendertag steht fest, was **Pflicht** war (`required`, Schlüssel wie `en:written`) und
was **erledigt** wurde (`done`). Während des Tages wird der Eintrag bei jeder Berechnung von „Heute zu
tun“ nachgeführt (neue Aufgaben kommen dazu, offene Aufgaben einer gelöschten/pausierten Liste fallen
weg, erledigte bleiben) und jede fertige Runde eingetragen. **Nachts um 03:00 deutscher Zeit**
(Cron `0 1 * * *` und `0 2 * * *` UTC, es arbeitet nur der Lauf, der in Deutschland 3 Uhr ist;
`closeDays` in `src/lib/db.ts`) wird der Vortag abgeschlossen: Hat das Kind die App nicht geöffnet,
bekommt der Tag die Aufgaben, die er gehabt hätte; danach ändert sich der Eintrag nie mehr. Dabei werden
nicht beendete Runden des Vortags gelöscht. **Woche, Serie und Eltern-Ampel lesen für vergangene Tage nur
diese Einträge, für heute den Live-Stand.** Die alten Tagespläne (`daily_plans`, Migrationen `0016`/`0021`)
wurden übernommen und werden nicht mehr gelesen. Alle Tagesgrenzen sind deutsche Kalendertage
(`berlinDate`), auch in `kidProgress`, Statistik und Lernplan.

**Einstellungen je Kind** (nur per MCP `update_kid`, kein UI; Spalten `kids.plan_langs`,
`kids.plan_styles`, Migration `0023`): `languages` (welche Sprachen auf „Heute zu tun“ stehen; Standard:
alle Sprachen der aktiven Listen), `task_types` (`mc`, `written`, `oral`; Standard: alle),
`daily_new_limit` (neue Wörter pro Tag und Sprache, Standard 10; Testwörter werden trotzdem eingeführt) und
`session_size` (Aufgaben pro Runde, Standard 10). `list_kids`/`kid_progress` zeigen sie an.

## Schriftlicher Test ✏️

„Heute zu tun“ → **schriftlicher Test** (`/k/<kind>/test?lang=…`) wählt **10 Wörter** der Sprache
(bekannte zuerst, aufgefüllt mit zuletzt geübten, dann neuen; weniger nur, wenn die Sprache weniger hat;
ein angefangener Test desselben Tages wird fortgesetzt) und zeigt sie nummeriert auf **einem Bildschirm**. Das Kind schreibt „1. …, 2. …“ auf
Papier und macht **ein Foto**. Ohne Kamera (verweigert oder kein Gerät) ist der Test mit einer
Anleitung zum Erlauben gesperrt; die Aufgabe bleibt offen. Das Foto wird im Browser auf max. 1600 px
verkleinert, an den Server geschickt und **nicht gespeichert**: Claude (`claude-sonnet-5-5`, ohne
Ausweichmodell; klappt das Lesen nicht, sieht das Kind einen Fehler, Structured Outputs) schreibt nur ab, was dasteht – inkl. Rechtschreibfehlern – und sagt, ob es ein
echtes Wort ist; das Modell bekommt je Nummer nur die erwartete *Sprache*, nie die Lösung. Die App
bewertet nach den Regeln oben: **richtig**, **fast richtig** (Korrektur und Grund werden gezeigt, FSRS
„Hard“) oder **falsch** (FSRS „Again“). **Keine Selbstkorrektur** – ist etwas falsch gelesen, macht das
Kind ein neues Foto (höchstens 5 je Test). **Fertig** → „7 von 10 richtig“; danach gibt es eine kurze
**Multiple-Choice-Runde der falschen Wörter** (nur Übung, ohne Wirkung auf FSRS und ohne Abhaken).
Der Test zählt als Aufgabe, wenn mindestens die Hälfte beantwortet ist.

Jede Antwort geht als Abfrage mit `mode = 'test'`, `style = 'photo'` in den Lernplan. Tests liegen in
D1 (`tests`); Eltern sehen sie auf der Kind-Seite, Claude im Tool `kid_progress`.

Secret: `wrangler secret put ANTHROPIC_API_KEY`. Lokal liest mit `TRANSCRIBE_STUB=1` in `.dev.vars`
ein Platzhalter „die Lösungen mit einem Tippfehler“ (nur auf localhost wirksam); für echtes Lesen
stattdessen `ANTHROPIC_API_KEY=…` in `.dev.vars` eintragen.

## Vorlesen und Sprache (Azure AI Speech) 🔊

- **Vorlesen** nur mit Azure-Neural-Stimmen – der Browser liest nie selbst (kein `speechSynthesis`):
  `GET /api/audio/<sprache>/<text>`
  (hinter dem Login, eine feste URL je Text, `cache-control: private, max-age=31536000, immutable`; der
  PWA-Service-Worker cacht `/api/audio/` cache-first). Der Server holt den Clip aus **R2**
  (`vokabeltrainer-audio`, Binding `AUDIO`; Schlüssel `tts/azure/<stimme>/sha256(stimme, tempo, text)`)
  oder erzeugt ihn per REST (SSML, `-10 %` Tempo, mp3 24 kHz/48 kbit) und legt ihn ab.
- **Vorab erzeugen:** `add_vocab`, `update_vocab` (geänderter Text) und `update_list` (geänderte
  Sprache) legen je Text eine Nachricht `{text, lang}` in die **Queue** `vokabeltrainer-tts`
  (dedupliziert, `sendBatch`), ebenso gespeicherte Multiple-Choice-Distraktoren (Claude oder Eltern)
  und jede Übungsseite für alle Texte ihrer Runde (Frage, Lösung, MC-Optionen; vorhandene Clips
  überspringt der Consumer per R2-`head`). Queue und Abspiel-Route normalisieren gleich
  (`ttsText`, `src/lib/tts-text.ts`) und treffen so denselben R2-Schlüssel. Der `queue()`-Handler in `src/worker.ts` erzeugt fehlende Clips unter
  demselben Schlüssel (vorhandene werden übersprungen); Fehler → `retry` mit Backoff, nach 5 Versuchen
  in die Dead-Letter-Queue `vokabeltrainer-tts-dlq`. Hängt die Queue, erzeugt die Abspiel-Route den
  Clip beim ersten Tippen (≈ 0,8 s). Einmalig für alle vorhandenen Wörter:
  `NODE_USE_ENV_PROXY=1 node scripts/backfill-tts.mjs` (`--dry-run` zählt nur; auch nach einer
  Änderung von `SSML_VERSION`, dann haben alle Clips neue Schlüssel).
- **Stimmen** (`src/lib/voices.ts`): wo vorhanden Azure-DragonHD-Stimmen (de Seraphina, en-GB Sonia,
  fr Vivienne, es Ximena, it Isabella, zh Xiaochen, ja Nanami; Sprache per `<lang>` festgelegt), sonst
  Standard-Neural (nl Fenna, pt-PT Raquel, ru Svetlana, pl Zofia, tr Emel, el Athina, sv Sofie,
  da Christel). Latein hat keine Stimme: kein 🔊.
- **Fehler:** Azure-Fehler (5xx, 429, Timeout, Netz) versucht der Server ein zweites Mal
  (`SYNTH_TRIES`). Der Browser versucht einen Clip dreimal (Pausen 0,5 s und 1,5 s,
  `src/lib/play-retry.ts`); klappt es nicht, zeigt der Lautsprecher kurz 🔇 und eine kleine Leiste
  „Kein Ton verfügbar“ – nie die Browserstimme. Ohne Azure (Previews ohne Schlüssel) gibt es keine
  🔊-Knöpfe. Die Browser-Spracherkennung (`webkitSpeechRecognition`) ist ebenfalls entfernt.
- **Fehlerprotokoll** (`tts_failures`, `src/lib/tts-failures.ts`): je Sprache + gesprochenem Text
  mit Anzahl, erstem/letztem Auftreten, Quelle (`queue` nach dem letzten Queue-Versuch, `endpoint`,
  `client` = „Kein Ton verfügbar“ über `POST /api/tts-failures`, Login, Kind der Familie,
  begrenzt), Fehler/Status, Versuchen, R2-Schlüssel und Wort/Liste/Kind. App-Admins sehen es per
  MCP-Tool `tts_failures` (Filter `lang`, `since`, `status`, `limit`; `action=resolve` markiert
  erledigt, `action=retry` stellt die Clips neu in die Queue und erledigt sie bei Erfolg selbst).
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

Auf der Lernkarte (auch nach der Bewertung) gibt es oben rechts einen kleinen
Knopf **„⚑ Problem melden“**. Er öffnet „Was ist los?“: Schnellauswahl (Wort falsch vorgelesen ·
Antwort falsch bewertet · Vokabel oder Übersetzung falsch · Mikrofon/Technik · Sonstiges), ein großes
Mikrofon für eine kurze Sprachnachricht (bis 30 s; das Mikrofon wird beim Schließen freigegeben), ein
optionales Textfeld und die Frage **„Sollen wir die Infos zu dieser Vokabel mitschicken?“**. Nur bei
„Ja“ werden Kartenkontext (Vokabel, Richtung, Modus, vorgelesener Clip + Azure-Stimme, Antwort/Transkript,
Bewertung, Seiten-URL, Build-ID, User-Agent) und die Audiodatei (R2 `reports/<id>.wav`) gespeichert;
sonst nur Kategorie, Beschreibung, Zeit, Kind und Familie.

- `POST /api/reports` (Login, Kind muss zur Familie gehören): Sprachnachricht → Azure-Erkennung (de-DE),
  danach ein kurzer Claude-Aufruf (Haiku 5.5, strukturierte Ausgabe) für Ein-Zeilen-Zusammenfassung,
  Kategorievorschlag und Hinweis zum Nachstellen. Fällt Erkennung, Claude oder R2 aus, wird nichts
  gespeichert: Antwort 503 („Das hat gerade nicht geklappt, bitte später noch mal.“), der Browser legt
  die Meldung in die Outbox und schickt sie später erneut. Ohne eingerichtete Dienste (Previews) entfällt
  der jeweilige Schritt.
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
## Multiple Choice und Ablenker 🔘

Neue Wörter werden erst **erkannt**, dann **erinnert**: Kennenlernen, dann Multiple Choice (das
deutsche Wort, vier Antworten in der Fremdsprache); nach zwei richtigen MC-Antworten in Folge wird das
Wort frei abgefragt (mündlich, im Test). Erkennen ist leichter als Erinnern; Auswählen unter
plausiblen Ablenkern ist schon Abrufübung (Little, Bjork et al. 2012), das freie Erinnern bleibt die
„wünschenswerte Erschwernis“ (Bjork 1994). Für FSRS: richtig im MC = „hard“, falsch = „again“
(`style = 'mc'`); MC auf schon bekannte Wörter (Auffüllen, Übung nach dem Test) ändert nichts.

- **Ablenker:** Claude Haiku 5.5 (`MODEL` in `src/lib/distractors.ts`, Thinking aus, Effort low) schreibt beim
  Anlegen/Ändern eines Worts 3–5 falsche Antworten je Richtung – gleiche Wortart, ähnlich geschrieben
  oder klingend bzw. aus demselben Thema, nie ein Synonym. Das läuft in derselben Queue wie die
  Vorlese-Clips (`DistractorJob` in `src/lib/tts-queue.ts`) und wird in `vocab_distractors` gespeichert
  (Migration 0017; veraltet, sobald sich der Worttext ändert). Bestehende Wörter werden beim Üben
  nachgezogen (je Aufruf bis zu 100). Eltern können über MCP (`add_vocab`/`update_vocab`,
  `distractors`) eigene angeben. Solange keine da sind (Job noch in der Queue, oder ein fehlgeschlagener
  Claude-Aufruf wird von der Queue geloggt und wiederholt), dienen andere Wörter der Liste als Ablenker
  (`listDistractors`: gleicher Artikel, ähnliche Länge zuerst, nie ein Wort mit derselben Bedeutung).

## Vokabeltests 📅

Eltern tragen Tests für ein Kind unter `/eltern/verwalten` oder über Claude ein, Klassentests nur über Claude (`create_exam`: Name, Datum `JJJJ-MM-TT`, Liste und
Auswahl: ganze Liste, Wörter mit bestimmten **Tags**, einzelne Wörter, Kombinationen inkl.
`exclude_tags`, optional ein Nummernbereich). Tabellen `exams` und `exam_vocab`
(`migrations/0006_exams.sql`). Ist die Liste eine **Klassenliste**, wird es ein **Klassentest**
(`exams.class_id`, `migrations/0008_class_exams.sql`): er gilt nur für die Kinder (der Familien der
Klasse), die **seine Liste zugewiesen** haben (auch pausiert; `examForKidSql` in `src/lib/db.ts`), jedes
mit seinem eigenen Stand; ändern/löschen darf ihn jede Familie der Klasse. Eltern können einen Test für
ein einzelnes Kind **ausblenden** (`hide_exam` bzw. Schalter auf der Kind-Seite unter
`/eltern/verwalten/kind/<id>`, Tabelle `exam_hidden`, `migrations/0020_exam_hidden.sql`): dann zählt er für
dieses Kind nicht für Runden, „Heute zu tun“ und Startseite. Mit
`family_only=true` (und `kid`) gilt er nur für ein Kind. Ist der Test vorbei und saß jedes Wort zuletzt,
gibt es das Abzeichen **Testheld**. Bis zum Testtag steht der Test oben auf der Startseite: Countdown, Wörter, wie viele sicher sitzen,
Balken und ein Satz zur Bereitschaft. Abgefragt wird immer **Deutsch → Fremdsprache**; eigene
Testrunden oder einen Probetest gibt es nicht mehr – die Testwörter kommen in den normalen Aufgaben
von „Heute zu tun“. Danach verschwindet der Test für das Kind; Eltern und MCP sehen ihn weiter mit dem
Stand am Testtag.

- **Bereitschaft** (`examReadiness` in `src/lib/exam.ts`): dieselben Stufen nach Tagen wie oben,
  aus den bewerteten Antworten (keine Wiederholungen innerhalb einer Runde). *Sicher* = zuletzt
  richtig und an zwei späteren Tagen als dem Kennenlern-Tag richtig; *fast sicher* = an einem
  späteren Tag; *am Lernen* = zuletzt falsch oder nur am Kennenlern-Tag richtig; *neu*. Auch die
  Rückmeldung im Browser nach einer Testrunde rechnet so (`withAnswer`). Daraus „Super vorbereitet!“,
  „Fast geschafft. Bei 5 Wörtern hakt es noch …“ (höchstens ein Viertel offen) oder „4 Wörter sitzen
  noch nicht. Bis Freitag sind es noch 3 Tage – übe am besten jeden Tag eine Runde.“
- **Testwörter in den Runden** (`examWordsPerRound` in `src/lib/exam.ts`): in den 7 Tagen vor dem Test
  dominieren sie (4–7 Tage vorher 6 von 10, 2–3 Tage 7, Vortag 8; mehr als 7 Tage vorher 2), bis sie
  sitzen; die Wörter **aller anstehenden Tests einer Sprache** werden gemischt. Am Testtag sind die
  Aufgaben der Sprache freiwillig.
- **Rechtzeitig einführen:** noch nie geübte Testwörter werden auf die Tage bis 3 Tage vor dem Test
  verteilt, höchstens **10 pro Tag** (`examCoverage`), und kommen in der MC-Runde zuerst. Reicht das
  nicht mehr, warnt die Kind-Seite im Elternbereich (und `kid_progress`). In den 3 Tagen vor einem Test
  kommen keine anderen neuen Wörter dazu. Begründung: Cepeda et al. 2008, Kornell 2009.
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
`en`, `fr`, `la`). Eine Liste wird Kindern zugewiesen; der Lernstand liegt je Kind × Wort × Richtung
(genutzt wird nur noch Deutsch → Fremdsprache). Datenbank ist **Cloudflare D1** (SQLite) – relational passt hier besser als KV.
Schema: `migrations/`.

Elternbereich: `/eltern` zeigt Ampel, Lernstand, Listen und Tests (lesend). Unter **`/eltern/verwalten`**
pflegen Eltern ohne Claude-Abo alles Wichtige im Browser (mobil zuerst, reine HTML-Formulare):

- **Kinder** anlegen (Name, Bild, Farbe), bearbeiten (auch Aufgaben pro Runde, Wochenziel), löschen
  (Bestätigungsseite mit allem, was verloren geht); Kind einer Klasse zuordnen oder herausnehmen
  (optional mit allen Listen der Klasse).
- **Zuweisungen**: eigene und Klassenlisten einem Kind zuweisen, pausieren, entfernen.
- **Listen und Wörter**: Liste anlegen (Sprache; Klasse oder nur Familie – Standard wie `create_list`),
  umbenennen, löschen (Bestätigung), in eine Klasse verschieben, als eigene Kopie anlegen; Wörter
  einzeln (Fremdwort, Deutsch, Beispiel, Tags) oder viele auf einmal einfügen (ein Paar pro Zeile,
  getrennt durch Tab, `;`, `=` oder ` – `), Wort ändern (inkl. Hinweis, Tags) und löschen (Bestätigung).
- **Vokabeltests** eintragen (Liste, Datum, ganze Klasse oder ein Kind, Wörter: alle, Tags, Bereich oder
  angekreuzt; abgefragt wird Deutsch → Fremdsprache), ändern, löschen (Bestätigung).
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

**Modelle und Fehler:** Handschrift vom Foto lesen: `claude-sonnet-5-5`. Alles andere (Tipp nach
mündlicher Antwort, Ablenker, Zusammenfassung von Problemmeldungen): `claude-haiku-5-5` mit
`thinking: disabled` und Effort low. **Keine Fallbacks:** kein Ausweichmodell, kein
`server-side-fallback`, kein stiller Ersatzweg. Schlägt ein Dienst fehl, wird geloggt und dem Nutzer
ein Fehler gezeigt (Hintergrundjobs: die Queue wiederholt). SDK `maxRetries: 1`.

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
`src/pwa/integration.ts`) hält die App-Dateien vor und merkt sich besuchte Seiten. Unbekannte Seiten
zeigen offline „Du bist offline …“.

### Offline-Modus 📥

Wie bei Duolingos heruntergeladenen Lektionen bzw. Anki (offline zuerst): **Wird die Kinderseite online
geöffnet, lädt die App „Heute zu tun“ für unterwegs** (`src/scripts/offline.ts`, reine Regeln in
`src/lib/offline.ts`). Dafür wird jede offene Aufgabe einmal im Hintergrund abgerufen – das legt ihre Runde
(`task_rounds`) bzw. den schriftlichen Test schon jetzt an, statt erst beim Antippen; „angefangen“ zeigt die
Kinderseite trotzdem erst ab der ersten Antwort bzw. dem ersten gelesenen Foto. Der Service Worker behält die
Seiten (mit Wörtern, Multiple-Choice-Optionen samt Ablenkern) und alle Azure-Clips der Runden (Frage,
Antwort, Optionen) im Audio-Cache. Höchstens alle 15 Minuten je Kind; danach steht unter den Aufgaben
„📥 Für unterwegs geladen“.

- **Multiple Choice** geht offline vollständig. Der Stand einer Runde wird zusätzlich auf dem Tablet
  gemerkt (die gespeicherte Seite kennt nur den Stand beim Laden); eine hier beendete Runde wird nicht
  ein zweites Mal gespielt („Diese Runde ist schon vorbei“).
- **Schriftlicher Test:** Die Wörter stehen offline da, das Foto wird gemacht und im Tablet gespeichert
  (IndexedDB) – „Es wird korrigiert, sobald du wieder online bist“. Beim nächsten Netz wird es gelesen und
  mit den Noten der App abgeschlossen (wie „Fertig“; es gibt keine Selbstkorrektur); erst dann ist die
  Aufgabe erledigt. Ist das Foto nicht lesbar, sagt es die Testseite und bittet um ein neues.
- **Mündlich** braucht die Spracherkennung von Azure: offline ist die Aufgabe ausgegraut,
  „Mündlich geht nur mit Internet“ (kein Ausweichen auf Selbstbewertung).

**Sync:** Antworten (`vt-outbox`), beendete Runden (`vt-rounds`) und Test-Fotos werden in dieser Reihenfolge
geschickt – bei jedem Seitenaufruf, wenn das Netz zurückkommt und wenn die App wieder sichtbar wird
(`src/scripts/pwa.ts`). Background Sync gibt es auf iPad/Safari nicht, deshalb kein Hintergrund-Upload
bei geschlossener App. Alles ist idempotent: Antworten tragen eine auf dem Tablet erzeugte id
(`reviews.client_id`, Migration 0024 – doppelt gesendet wird einmal gespeichert), Runden ihre Runden-id,
ein Test wird nur einmal abgeschlossen. Gezählt wird für den Tag, an dem gespielt wurde (Antwort `at`,
Runde `startedAt` + Dauer, Test: Zeitpunkt des Fotos, je höchstens 7 Tage zurück). Kommt eine Runde oder ein Test erst nach dem
nächtlichen Abschluss an, wird die Aufgabe trotzdem beim gespielten Tag in `done` ergänzt – die einzige
Änderung, die ein abgeschlossener Tag erlaubt (nur hinzufügen, `required` bleibt). Weil Test und Runden einer
Sprache zusammen angelegt werden, meiden sie nach Möglichkeit die Wörter der anderen offenen Aufgaben des
Tages (`wordsInTodaysTodos`, `pickAvoiding`). Der Server ist die
Wahrheit, es gibt keine Konfliktanzeige. Unten links zeigt die App, was noch wartet
(„☁️ 3 Antworten warten auf Upload“).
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
  zeigt „nicht eingerichtet“, Vorlesen gibt es nicht (keine 🔊-Knöpfe), Fotos lesen geht nicht.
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
