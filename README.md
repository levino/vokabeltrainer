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

Elternbereich: `/eltern` (Kinder, Listen, Vokabeln einzeln oder per Copy-&-Paste, Zuweisungen,
Lernstand, schwierige Wörter). Optional mit **Eltern-PIN**, damit die Kinder am Tablet nicht
hineinkommen.

## KI / MCP

`https://<host>/mcp` ist ein MCP-Server (Streamable HTTP). Die App bringt – wie go-ranking – einen
eigenen OAuth-2.1-Authorization-Server mit Dynamic Client Registration und PKCE mit, weil Zitadel kein
DCR kann; wer zustimmt, ist über den normalen Web-Login bei `id.levinkeller.de` identifiziert.

In Claude: *Einstellungen → Connectors → Benutzerdefinierten Connector hinzufügen* → URL eintragen.
Dann z. B.: „Hier ist ein Foto von Unit 4 – lege die Liste an und weise sie Mia zu.“

Tools: `overview`, `create_kid`, `update_kid`, `delete_kid`, `create_list`, `update_list`, `delete_list`,
`add_vocab`, `list_vocab`, `update_vocab`, `delete_vocab`, `assign_list`, `pause_list`, `unassign_list`,
`kid_progress`, `invite_parent`. Löschende Tools liefern ohne `confirm=true` nur eine Vorschau.

## Einrichtung

1. **D1 anlegen** und die ID in `wrangler.jsonc` eintragen:
   ```bash
   npx wrangler d1 create vokabeltrainer
   ```
2. **Zitadel** (`id.levinkeller.de`, Org `levinkeller`): Projekt `vokabeltrainer`, Web-App (OIDC,
   Code-Flow, Auth-Methode *Basic*), Redirect-URI `https://<host>/auth/callback`,
   Post-Logout-URI `https://<host>/login`. Client-ID in `wrangler.jsonc` → `vars.OIDC_CLIENT_ID`.
3. **Secrets** setzen:
   ```bash
   npx wrangler secret put OIDC_CLIENT_SECRET
   ```
   ```bash
   openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
   ```
4. **Cloudflare Workers Builds** mit dem GitHub-Repo verbinden:
   Build-Befehl `npm run build`, Deploy-Befehl `npm run deploy`
   (wendet die D1-Migrationen an und deployt den Worker).
5. Optional `ALLOWED_EMAILS` (kommagetrennt) setzen, um den Login auf bestimmte Konten zu beschränken.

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

Stack: Astro 7 (SSR) auf Cloudflare Workers via `@astrojs/cloudflare`, D1, TypeScript, ohne UI-Framework.
