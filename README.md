# Vokabeltrainer

Vokabeltrainer für die Kinder, gebaut fürs Tablet. Ein Elternteil meldet sich einmal über
`id.levinkeller.de` (Zitadel) an, danach tippen die Kinder ihr Profil an und lernen:

1. Das Wort erscheint (auf Wunsch vorgelesen 🔊).
2. Das Kind schreibt die Lösung auf einen Zettel **oder sagt sie** (🎤, Spracherkennung im Browser).
3. **Aufdecken**, dann ehrlich bewerten: ❌ Nicht gewusst · 🤔 Fast · ✅ Gewusst.
   Nach dem Sprechen schlägt die App die Bewertung vor.
4. Nicht gewusste Wörter kommen in derselben Runde ein paar Karten später noch einmal.
5. **Aussprache üben** 🗣️: Wort vorsprechen lassen, nachsprechen, die Spracherkennung prüft.

**Pauken** ist der Modus vor der Klassenarbeit: alle Wörter einer Liste, gemischt, bis jedes einmal
sitzt. Er verschiebt den Lernplan nicht.

## Test schreiben 📝

Auf der Startseite des Kindes: **Test schreiben** wählt 8 Wörter aus den aktiven Listen (bevorzugt
schon gelernte, sonst beliebige; Richtung wie zugewiesen, bei „beide“ eine davon) und zeigt sie
nummeriert. Das Kind schreibt „1. …, 2. …“ auf Papier und fotografiert den Zettel. Das Foto wird im
Browser auf max. 1600 px verkleinert, an den Server geschickt und **nicht gespeichert**:
Claude (`claude-sonnet-5-5`, offizielles `@anthropic-ai/sdk`, Structured Outputs, `effort: low`,
Server-Fallback bei Ablehnung) schreibt nur ab, was dasteht – inkl. Rechtschreibfehlern. Das Modell
bekommt je Nummer nur die erwartete *Sprache*, nie die Lösung. Bewertet wird in der App mit derselben
unscharfen Prüfung wie beim Lernen (Artikel, Akzente, kleine Tippfehler → richtig / fast / falsch).
Das Kind sieht pro Nummer, was gelesen wurde, die Lösung und die Bewertung und kann jede korrigieren
(„war doch richtig“ / „doch falsch“), dann **Fertig** → „6 von 8 richtig“. Klappt das Lesen nicht:
neues Foto oder **selbst korrigieren** (Lösungen aufdecken, ❌ 🤔 ✅).

Jede Antwort geht als Abfrage mit `mode = 'test'` in den Lernplan (wie beim Lernen, also mit
Wirkung auf die Wiederholungstermine – eine aufgeschriebene Antwort ohne Hilfe ist ein mindestens so
guter Beleg wie eine Lernkarte), bleibt in `reviews` aber vom Lernen unterscheidbar. Tests liegen in
D1 (`tests`, `migrations/0002_tests.sql`); Eltern sehen sie auf der Kind-Seite, Claude im Tool
`kid_progress`. Pro Test werden höchstens 5 Fotos gelesen (je ca. 1 Cent).

Secret: `wrangler secret put ANTHROPIC_API_KEY`. Lokal liest mit `TRANSCRIBE_STUB=1` in `.dev.vars`
ein Platzhalter „die Lösungen mit einem Tippfehler“ (nur auf localhost wirksam); für echtes Lesen
stattdessen `ANTHROPIC_API_KEY=…` in `.dev.vars` eintragen.

## Punkte, Level & Abzeichen 🏅

- **Punkte** für jede Antwort (✅ 10, 🤔 5, ❌ fürs Probieren 2 – auch beim Pauken und im Test), +20 für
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
(`POST /api/review`) und im Test (`POST /k/<kind>/test`, `/api/tests/<id>/read|finish`), sowie An- und Abmelden.

## KI / MCP

`https://vokabeltrainer.levinkeller.de/mcp` ist ein MCP-Server (Streamable HTTP, offizielles
`@modelcontextprotocol/sdk`, zustandslos). Davor sitzt Cloudflares
[`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider)
(`src/worker.ts` umhüllt Astro): Discovery, Dynamic Client Registration, Client ID Metadata Documents,
PKCE, Token-Endpoint mit Refresh-Token-Rotation und Widerruf. Tokens liegen nur gehasht in KV
(`OAUTH_KV`). Die Zustimmungsseite `/oauth/authorize` gehört der App und setzt den normalen Login über
`id.levinkeller.de` voraus – Zitadel selbst kann kein DCR, deshalb gibt die App die MCP-Tokens aus.

In Claude: *Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen* → URL eintragen.
Dann z. B.: „Hier ist ein Foto von Unit 4 – lege die Liste an und weise sie Mia zu.“

Tools: `overview`, `create_kid`, `update_kid`, `delete_kid`, `create_list`, `update_list`, `delete_list`,
`add_vocab`, `list_vocab`, `update_vocab`, `delete_vocab`, `assign_list`, `pause_list`, `unassign_list`,
`kid_progress`, `invite_parent`. Löschende Tools liefern ohne `confirm=true` nur eine Vorschau.

## Betrieb

| | |
|---|---|
| Domain | `vokabeltrainer.levinkeller.de` (Custom Domain des Workers `vokabeltrainer`, Account „Levins Projekte“) |
| Datenbank | D1 `vokabeltrainer` (`64aafd3e-…`), Migrationen in `migrations/`, laufen bei jedem Deploy |
| OAuth-Speicher | KV `vokabeltrainer-oauth` (`OAUTH_KV`) |
| Login | Zitadel `id.levinkeller.de`, Projekt `vokabeltrainer`, App `vokabeltrainer-web` (Code-Flow, Client-Secret **und** PKCE) |
| Secrets | `OIDC_CLIENT_SECRET`, `ANTHROPIC_API_KEY` (Worker-Secrets). Der Schlüssel für Session-Cookies erzeugt die App selbst und legt ihn in D1 ab (`app_secrets`). |
| Deploy | Cloudflare Workers Builds aus `main`: Build `npm run build`, Deploy `npm run deploy` |
| Previews | Jeder andere Branch: `npm run deploy:preview` → `wrangler preview`, eigene D1 `vokabeltrainer-preview` und KV `vokabeltrainer-preview-oauth`, mit Demodaten |

### Vorschauen (Preview-Deployments)

Branches außer `main` werden als Preview des Workers ausgerollt
(`https://<branch>-vokabeltrainer.post-505.workers.dev`, `/` im Branchnamen wird `-`).
Sie berühren keine Produktionsdaten:

- Der `previews`-Block in `wrangler.jsonc` bindet `DB` an die D1
  `vokabeltrainer-preview` und `OAUTH_KV` an die KV `vokabeltrainer-preview-oauth`
  und setzt `PREVIEW=1` (Vars und Bindings werden nicht von oben geerbt).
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
Lokal gibt es unter `/login` einen Test-Login (nur mit `DEV_LOGIN=1` und nur auf localhost). Mit `npx wrangler d1 execute DB --local --file scripts/seed-preview.sql` bekommt er dieselben Demodaten wie die Previews.

```bash
npm test
```
```bash
BASE_URL=http://localhost:4321 npm run e2e
```

Stack: Astro 7 (SSR) auf Cloudflare Workers via `@astrojs/cloudflare`, D1, KV, TypeScript, ohne UI-Framework.
