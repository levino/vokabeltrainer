# Vokabeltrainer

Vokabeltrainer für die Kinder, gebaut fürs Tablet. Ein Elternteil meldet sich einmal über
`id.fws-maschsee-test.de` (Zitadel der Freien Waldorfschule Hannover-Maschsee) an, danach tippen die Kinder ihr Profil an und lernen:

Vor jeder Runde wählt das Kind, **wie** es übt (auf der Kinderseite zwei Knöpfe, sonst eine
Auswahlseite):

**✏️ Schriftlich**
1. Das Wort erscheint (🔊 liest es vor, neue Fremdwörter einmal automatisch).
2. Das Kind schreibt die Lösung auf einen Zettel, tippt **Aufdecken** und bewertet ehrlich:
   nur noch ❌ **Falsch** · ✅ **Richtig** (kein „Fast“ mehr; `again` / `good` im Lernplan).

**🎤 Mündlich**
1. Das Kind tippt auf das große 🎤 und sagt die Lösung (Aufnahme endet nach einer Sprechpause, nach
   8 s oder auf Tippen).
2. Die Aufnahme geht als 16-kHz-WAV an den Server, der sie an **Azure AI Speech** weiterreicht. Zwei
   Anfragen laufen parallel: eine reine Erkennung entscheidet, *was* gesagt wurde (dieselbe unscharfe
   Prüfung wie beim Test, für Gesprochenes etwas strenger: kurze Wörter müssen stimmen), eine
   **Aussprachebewertung** (Pronunciation Assessment, Referenz = Lösung) sagt, *wie gut*. Getrennt,
   weil die Referenz die Erkennung verbiegt: ein „the house“ gegen die Referenz „the mouse“ kommt als
   „the mouse“ (88/100) zurück.
3. Das Kind sieht ✅ Richtig / ❌ Nicht ganz, was verstanden wurde, bei Fremdsprache die Aussprache
   (Sterne, Punkte, schwache Wörter farbig markiert) und kann **„War doch richtig“** / „War doch falsch“
   tippen, dann **Weiter**. Bei falscher Antwort wird die Lösung vorgelesen.
4. Nur wenn die Antwort falsch oder die Aussprache schwach war (gesamt < 70 oder ein Wort < 60), schreibt
   **Claude** (`claude-sonnet-5-5`, `effort: low`, ohne Denken, Server-Fallback) ein, zwei ermutigende
   Sätze dazu – getrennt nachgeladen, damit das Ergebnis sofort da ist.
5. Nach dem Aufdecken: 🔊 **Richtig anhören** und 🗣️ **Nachsprechen üben** (bewertet nur die Aussprache
   des Fremdworts, ändert die Bewertung nicht). 🤷 **Weiß ich nicht** zeigt die Lösung (zählt als falsch).
6. Rückfall auf Selbstbewertung: nichts verstanden → „Noch mal?“ oder **Selbst prüfen**; Mikrofon
   verweigert/nicht vorhanden, Dienst gestört oder nicht eingerichtet → für den Rest der Runde
   Aufdecken + ❌/✅ mit Hinweis. Sprachen ohne Azure-Stimme (Latein) prüft das Kind immer selbst.

Nicht gewusste Wörter kommen in derselben Runde ein paar Karten später noch einmal. Ältere gespeicherte
Bewertungen „fast“ (`hard`) bleiben gültig; die Lernverfahren kennen sie weiterhin.

**Pauken** ist der Modus vor der Klassenarbeit: alle Wörter einer Liste, gemischt, bis jedes einmal
sitzt. Er verschiebt den Lernplan nicht.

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
  und `resolve_problem_report` (id, Notiz). Wer in `REPORT_ADMIN_EMAILS` (Var in `wrangler.jsonc`,
  kommagetrennt) steht, sieht mit `all=true` die Meldungen aller Familien. Die Sprachnachricht ist
  eingeloggt unter `/api/reports/<id>/audio` abrufbar.
- Die Lernseite meldet die aktuelle Karte per DOM-Event `vt:card` (Vertrag in
  `src/components/ReportProblem.astro`). Lokal liefern `SPEECH_STUB=1`/`TRANSCRIBE_STUB=1` Stub-Transkript
  und Stub-Zusammenfassung; e2e: `BASE_URL=http://localhost:4321 node tests/e2e-report.mjs`.

## Lernmethoden (pro Kind einstellbar)

| Methode | Kurz |
|---|---|
| **Lernkartei (Leitner)** – Standard | 6 Fächer mit 1, 2, 4, 8, 16, 32 Tagen Abstand. Gewusst → ein Fach weiter, nicht gewusst → Fach 1, fast → bleibt. Für Kinder am leichtesten zu verstehen. |
| **SuperMemo 2** | Klassiker hinter dem frühen Anki: eigener Leichtigkeitsfaktor je Wort, Abstände 1, 6, dann × Faktor. |
| **FSRS** | Modernes Verfahren (Standard in Anki, via `ts-fsrs`): modelliert die Gedächtnisstabilität und fragt kurz vor dem Vergessen. Die wenigsten Wiederholungen. |

Für alle gilt: Termine fallen auf den Morgen des Tages; ein nicht gewusstes Wort kommt spätestens am
nächsten Tag wieder. Pro Kind gibt es ein Limit für neue Wörter pro Tag und Karten pro Runde.
Wird eine Liste in **beiden Richtungen** gelernt, kommt erst Fremdsprache → Deutsch, die Gegenrichtung
ab dem Folgetag.

## Datenmodell

Familie → Eltern (Zitadel-Accounts), Kinder (ohne eigenen Login), Vokabellisten (mit Sprache, z. B.
`en`, `fr`, `la`). Eine Liste wird Kindern mit einer Richtung zugewiesen; der Lernstand liegt je
Kind × Wort × Richtung. Datenbank ist **Cloudflare D1** (SQLite) – relational passt hier besser als KV.
Schema: `migrations/`.

Elternbereich: `/eltern` ist **nur lesend** (Kinder, Listen, Vokabeln, Zuweisungen, Lernstand,
schwierige Wörter, Einstellungen). Anlegen, Ändern und Löschen läuft ausschließlich über Claude mit dem
MCP-Connector (siehe unten). Vom Web aus wird nur geschrieben, was die Kinder beim Lernen antworten
(`POST /api/review`; `/api/speech` und `/api/audio` schreiben nichts in D1) und im Test (`POST /k/<kind>/test`, `/api/tests/<id>/read|finish`), sowie An- und Abmelden.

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
`add_vocab`, `list_vocab`, `update_vocab`, `delete_vocab`, `assign_list`, `pause_list`, `unassign_list`,
`kid_progress`, `invite_parent`. Löschende Tools liefern ohne `confirm=true` nur eine Vorschau.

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

## Betrieb

| | |
|---|---|
| Domain | `vokabeltrainer.fws-maschsee-test.de` (zusätzlich weiterhin `vokabeltrainer.levinkeller.de`; Custom Domains des Workers `vokabeltrainer`, Account „Levins Projekte“) |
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
`&stub=weak|wrong|silent` die anderen Fälle und nutzen Chromiums Fake-Mikrofon. Ein optionaler
Live-Test gegen Azure: `AZURE_SPEECH_KEY=… AZURE_LIVE_WAV=clip.wav npx vitest run tests/azure-live.test.ts`.

Lokal gibt es unter `/login` einen Test-Login (nur mit `DEV_LOGIN=1` und nur auf localhost). Mit `npx wrangler d1 execute DB --local --file scripts/seed-preview.sql` bekommt er dieselben Demodaten wie die Previews.

```bash
npm test
```
```bash
BASE_URL=http://localhost:4321 npm run e2e
```
PWA-Checks (Service Worker braucht den Build):
```bash
npm run build && npx wrangler d1 migrations apply DB --local
npx wrangler dev -c dist/server/wrangler.json --port 4601 --local-upstream localhost:4601 --persist-to .wrangler/state
BASE_URL=http://localhost:4601 node tests/e2e-pwa.mjs   # optional: PWA_SW_FILE=dist/client/sw.js testet den Update-Banner
```

Stack: Astro 7 (SSR) auf Cloudflare Workers via `@astrojs/cloudflare`, D1, KV, TypeScript, ohne UI-Framework.
