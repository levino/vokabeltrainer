# Arbeitsweise mit Levin (verbindlich)

- Der Hauptthread bleibt immer ansprechbar. Nie auf Deployments, Builds, Logs,
  Tests oder Ähnliches warten oder pollen: so etwas läuft immer in
  Hintergrund-Agents. Der Hauptthread delegiert, merged und antwortet.
- Mit Levin Deutsch sprechen; URLs, die er öffnen soll, direkt im Chat nennen.
- Änderungen über Pull Requests (Branch, PR gegen `main`), nicht mehr direkt
  auf `main` pushen.
- Im UI immer „üben“, nie „Pauken“.
- Tempo vor Vollständigkeit: Agents lassen vor dem Merge nicht alle Tests
  laufen (keine e2e-/Playwright-Läufe parallel in vielen Agents). Erst mergen,
  danach Tests fixen. Vor dem Merge reichen `astro check` und `build`;
  Migrationen, die echte Daten berühren, kurz gegen ein Prod-Backup prüfen.
- Den Zitadel-Admin-Token (id.fws-maschsee-test.de), den Levin per Secretdrop
  schickt, nach Benutzung **behalten** (Datei im Scratchpad, Modus 0600) und
  nicht löschen; nie ausgeben oder committen.
- Lern- und Übungslogik: bewährte Konzepte etablierter Apps (Anki/FSRS,
  Duolingo, phase6, cabuu, Quizlet) recherchieren und übernehmen, statt eigene
  Regeln zu erfinden. Abweichungen nur mit Begründung und Levins OK.
- Befunde und Entscheidungsfragen an Levin im Fließtext erklären (User-Story,
  ist das gewollt, was machen andere, was ist üblich), nicht als Abfrage-Fenster.
- Vorlesen nur mit Azure-Clips (R2-Cache, Retry). Nie die Sprachausgabe des
  Browsers verwenden; schlägt Azure fehl, „Kein Ton verfügbar“ anzeigen.
- Keine Fallbacks: Schlägt ein Dienst fehl, Fehler loggen und dem Nutzer
  anzeigen; kein Ausweichen auf andere Modelle, Dienste oder stille Ersatzwege.
  Haiku, wo es reicht.
- Levin nicht mit Detailentscheidungen belasten: Kleinkram selbst entscheiden
  (nach den Regeln hier und etablierten Konzepten) und nur kurz berichten.
  Nur grundlegende Fragen vorlegen, kurz und mit Empfehlung.
