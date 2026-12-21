# Härtung von ForgeHands

Stand: 2026-12-21. Lücken, die aus dem Code abgeleitet sind. Deployment ist nicht Teil dieser Liste (siehe `docs/decisions.md`, 2026-12-21). Jede Zeile nennt den Beleg im Code und, falls vorhanden, das bestehende Ticket.

## Innen (eigene Rechte, Daten, Läufe)

- [ ] [hoch] Der Worker bekommt das Forge-Token über `AGENT_SECRETS` und liest untrusted Text. Beleg: `src/runtime/config/direct.ts:86-101`, `:227`. Ticket: teilweise #1609. Richtung: Worker-Token auf Repo und Rolle verengen, Publisher-Token getrennt halten.
- [ ] [hoch] Der Agent liest Kommentare und Reviews selbst über die Forge-API. Die Trennung nach Login steht nur im Prompt-Text. Beleg: `src/agent/prompt.ts:250-265`, `:1147-1158`. Ticket: keins. Richtung: freigegebene Logins strukturiert liefern oder Kommentare vorab als Datenblock übergeben.
- [ ] [mittel] `AGENT_SECRETS` darf `STATUS_TOKEN`, `FORGE_WEBHOOK_SECRET` oder `OPENHANDS_API_KEY` nennen. Gesperrt ist nur `CONTROL_TOKEN`. Beleg: `src/runtime/config/load.ts:122-125`, `direct.ts:88-101`. Ticket: keins. Richtung: dieselbe Sperre für alle Server-Geheimnisse, beim Start abbrechen. → #1639
- [ ] [mittel] Das Ledger wird ohne `fsync` vor dem `rename` geschrieben. `stageConfig` macht das richtig. Beleg: `src/runtime/files.ts:31-37` gegen `:70-72`. Ticket: keins. Richtung: Temp-Datei vor dem `rename` synchronisieren, ggf. das Verzeichnis. → #1640
- [ ] [mittel] Es gibt kein Backup der letzten Ledger-Generation. Ein beschädigtes Ledger bricht den Start ab. Beleg: `src/store/job-store.ts:352-353`, `src/store/delivery-store.ts:20-27`. Ticket: keins. Richtung: vorherige Version als `.bak` halten und eine klare Wiederherstellungsmeldung ausgeben. → #1641
- [ ] [niedrig] Der Logger schwärzt nur nach Feldnamen, nicht Werte in Meldungstexten. Beleg: `src/logging/logger.ts:39-48`. Ticket: keins. Richtung: `redact()` aus `src/utils/redact.ts:28` auch auf Logtexte anwenden, die Forge- oder OpenHands-Fehler enthalten. → #1642

## Außen (Oberfläche, Webhooks, Tokens)

- [ ] [mittel] Die Webhook-Signatur deckt nur den Body. Event-Header und Delivery-ID sind ungeprüft und bestimmen den Dedupe-Schlüssel für 7 Tage. Beleg: `src/webhook/security.ts:8-24`, `src/server/app.ts:1117-1118`, `src/store/delivery-store.ts:4`. Ticket: keins. Richtung: Event und Delivery-ID in die Signatur einbeziehen oder einen Zeitstempel prüfen. → #1643
- [ ] [mittel] Ein `STATUS_TOKEN` öffnet Status-Seite, `/metrics`, `/api/audit` mit Replay und Export, `/api/decisions` und den WebSocket. Beleg: `src/server/app.ts:483-485`, `:287-289`, `:450-451`, `:1196-1203`, `src/server/audit.ts:239-241`. Ticket: #1622 (scoped RBAC), #1608 (Epic). Richtung: Rollen trennen, die Audit-Zeitleiste nur mit eigenem Scope.
- [ ] [mittel] Text aus Issue und Ticket ist gefenct, Kommentare und Reviews des Workers nicht. Beleg: `src/agent/prompt.ts:33-37`, `:137`, `:250-265`, `:1147-1171`. Ticket: keins. Richtung: auch den Forge-Text, den der Worker selbst holt, als Datenblock kennzeichnen (siehe Innen). → #1638
- [ ] [niedrig] Keine CSP, kein `frame-ancestors`/`X-Frame-Options` und kein `nosniff` auf HTML-Antworten von Status und Dashboard. Beleg: `src/server/app.ts:460-466`, `:530-533`. Ticket: keins. Richtung: `default-src 'self'`, `frame-ancestors 'none'`, `nosniff`. → #1644
- [ ] [niedrig] Keine Drosselung von Fehlversuchen auf Control-, Status- und Decision-Resolve-Routen. Schutz ist nur die Tokenlänge (mindestens 16). Beleg: `src/runtime/config/load.ts:118-121`, im Server kein Rate-Limit. Ticket: keins. Richtung: Fehlversuchszähler pro Quelle mit Backoff. → #1645
- [ ] [niedrig] Das Status-Session-Cookie ist 8 Stunden gültig und nicht widerrufbar. `Secure` hängt am Client-Header `X-Forwarded-Proto`. Beleg: `src/server/auth.ts:29-58`, `src/server/status-auth.ts:48-53`. Ticket: keins. Richtung: serverseitiger Widerruf, `Secure` aus der Konfiguration statt aus dem Client-Header. → #1646
- [ ] [niedrig] Der WebSocket `/dashboard/ws` hat keine Obergrenze für Clients und sendet jedem alle 3 Sekunden den vollen Status. Beleg: `src/server/websocket.ts`. Ticket: keins. Richtung: Obergrenze für gleichzeitige Verbindungen, Snapshot nur bei Änderung. → #1647

## Geprüft und vorhanden (keine Lücke)

Konstantzeit-Vergleich der Token (`src/server/auth.ts:4-27`). Kein Cookie-Pfad für Control-POSTs, daher kein CSRF (`app.ts:360-365`). Origin- und Sec-Fetch-Site-Prüfung beim Decision-Resolve (`app.ts:306-307`). Body-Limits und Content-Type-Prüfung bei POST (`app.ts:378-389`, `:539-552`). Webhook-Signatur vor dem JSON-Parsen (`app.ts:553`). Mindestlänge für Tokens und Webhook-Secret (`load.ts:72`, `:118-121`). Ledger-Dateien mit Modus 0600 (`files.ts:35`). Keine Weiterleitungen bei ausgehenden Aufrufen (`openhands.ts:43`, `forge/forgejo/index.ts:113`). Schwärzung in Handback-Kommentaren (`handback.ts:62-64`).
