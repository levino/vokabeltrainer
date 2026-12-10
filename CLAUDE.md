# Projektregeln

- Im UI immer „üben“, nie „Pauken“.
- Lern- und Übungslogik: bewährte Konzepte etablierter Apps (Anki/FSRS,
  Duolingo, phase6, cabuu, Quizlet) übernehmen, statt eigene Regeln zu
  erfinden; Abweichungen begründen.
- Vorlesen nur mit Azure-Clips (R2-Cache). Nie die Sprachausgabe des Browsers;
  schlägt Azure fehl, „Kein Ton verfügbar“ anzeigen.
- Keine Fallbacks: Schlägt ein Dienst fehl, Fehler loggen und dem Nutzer
  anzeigen; kein Ausweichen auf andere Modelle, Dienste oder stille Ersatzwege.
  Claude Haiku, wo es reicht.
- Migrationen, die echte Daten berühren, vorher gegen ein Prod-Backup prüfen.
- Datenbank: keine JSON-Spalten – Listen und Strukturen als eigene
  Zeilen/Tabellen mit Fremdschlüsseln; abgeleitete Werte berechnen statt
  speichern; Fremdschlüssel bekommen Indizes.
