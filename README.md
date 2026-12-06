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
(`POST /api/review`), sowie An- und Abmelden.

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
| Secrets | `OIDC_CLIENT_SECRET` (Worker-Secret). Der Schlüssel für Session-Cookies erzeugt die App selbst und legt ihn in D1 ab (`app_secrets`). |
| Deploy | Cloudflare Workers Builds aus `main`: Build `npm run build`, Deploy `npm run deploy` |

Optional `ALLOWED_EMAILS` (kommagetrennt) setzen, um den Login auf bestimmte Konten zu beschränken.

## Entwicklung

```bash
cp .dev.vars.example .dev.vars
```
```bash
npm install && npm run dev
```
Lokal gibt es unter `/login` einen Test-Login (nur mit `DEV_LOGIN=1` und nur auf localhost).

```bash
npm test
```
```bash
BASE_URL=http://localhost:4321 npm run e2e
```

Stack: Astro 7 (SSR) auf Cloudflare Workers via `@astrojs/cloudflare`, D1, KV, TypeScript, ohne UI-Framework.
