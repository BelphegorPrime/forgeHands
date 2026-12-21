# Offene Tickets: Abarbeitungsreihenfolge

Stand: 2026-12-21. Alle 95 offenen Issues von `marcel/forgeHands`. Die Reihenfolge ist von oben nach unten gedacht: zuerst die Entscheidungen, die andere Tickets freischalten, dann die Abhängigkeitsketten in ihrer Reihenfolge, danach die eigenständigen Tickets und zuletzt das Geparkte und die Epics. Abhängigkeiten sind die Forgejo-Abhängigkeiten.

Korrekturen gegenüber früheren Angaben: #215 bis #218, #175, #198, #313 sind **offen**. #1580 und #1581 sind **geschlossen**. Für #217, #218, #459, #1308, #1562, #1563 und #1573 sind die PRs schon gemergt, die Issues aber noch offen.

## 1. Entscheidungen des Operators (schalten andere Tickets frei)

- [ ] #1558 Operator: Deployment-Repository schützen und Komodo-Trigger einschränken, mit Mensch-Review und Mensch-Merge. Labels: needs:operator. Abhängig von: keine.
- [ ] #1559 Operator: GitOps-Bridge-Zugangsdaten für nicht-produktive Prüfung bereitstellen, im Bridge-Secret-Store. Labels: needs:operator. Abhängig von: keine.
- [ ] #1601 Retry nur annehmen, wenn sein Lauf exakt an die persistierte Quell-Hand-back gebunden ist; keine Ersatz-Requeues. Labels: ai:blocked ai:ready. Status: max_iterations, Mensch soll entscheiden (kleiner machen, Limit erhöhen oder verwerfen). Schaltet #1602 frei.
- [ ] #1626 Pure Decoder/Resolver für vertrauenswürdige Repo-Rollen-Policy bauen und testen, ohne Laufzeitverdrahtung. Labels: ai:blocked ai:ready. Status: stuck, Mensch soll entscheiden. Schaltet #1627 frei.
- [ ] #1566 Worker-Job-Basen vor dem Einreihen auflösen und für wartende Jobs persistieren. Labels: ai:blocked ai:ready. Status: max_iterations. Teilaufgabe in PR #1598 gemergt, Rest offen (Worker-Checkout liest die Basis noch nicht). Schaltet #1567 und #1549 frei.
- [ ] #215 Authentifizierte Scope-Hand-backs ohne Rundenverbrauch erfassen. Labels: ai:blocked ai:plan prio:high. Status: letzter Replan verbraucht. Die zwei Review-Punkte sind auf master nicht reproduzierbar; Entscheidung: Epic schließen oder neu planen. Schaltet #216 frei.
- [ ] #1166 Ticket-Klassifikation im Shadow-Modus vor dem Planer, standardmäßig aus, Provider per Konfiguration. Labels: ai:plan. Status: Operator-Frage offen (DecisionClient, Default-Schalter). Schaltet #1167 frei.
- [ ] #1448 Ticket-Größenprüfung vor Worker-Start, nach zwei max_iterations ein Lauf auf stärkerem Modell. Labels: ai:plan. Status: Operator-Frage offen.
- [ ] #1449 Ticket endet nach drei Läufen ohne PR und Kommentar mit ai:needs-human, sichtbar im Status. Labels: ai:plan. Status: Operator-Frage offen (Watchdog nach Neustart).
- [ ] #1614 Optionale Prüfung der Modellfamilien-Unabhängigkeit für Reviewer-Evidenz, mit Operator-Policy off/preferred/required. Labels: ai:plan. Status: Operator-Frage offen (OpenHands-Version, Antwortfeld).

## 2. Entscheidungs-Kette (Inbox), in dieser Reihenfolge

- [ ] #1602 Entscheidungs-Antworten pro Entscheidungs-ID seriell prüfen und die Frist vor der Auflösung erneut prüfen. Labels: ai:ready. Abhängig von: #1601.
- [ ] #1570 Veraltete oder nicht unterstützte Entscheidungs-Antworten vor dem Commit ablehnen, inklusive verzögertem Ablauf. Labels: ai:plan. Abhängig von: #1601, #1602, #1579, #1580, #1581. Status: Plan, aufgeteilt in #1601 und #1602.
- [ ] #1571 Entscheidungs-Fortsetzung und eingereihten Job in einem Ledger-Schreibvorgang atomar committen. Labels: ai:ready. Abhängig von: #1570.
- [ ] #1572 Entscheidungs-Retries beim Dispatch erneut prüfen und ein exaktes Forge-Audit verlangen. Labels: ai:ready. Abhängig von: #1571.
- [ ] #1573 Bekannte Legacy- und native Blocker als reine Lese-Zeilen im Inbox zeigen. Labels: ai:ready. Abhängig von: #1570. Status: PR #1594 gemergt, Issue offen.

## 3. Base-Branch-Kette, in dieser Reihenfolge

- [ ] #1567 Persistierte Job-Basis in den /status-Zeilen ausgeben, ohne alte Ledger zu brechen. Labels: ai:ready. Abhängig von: #1566.
- [ ] #1549 Ticket-gewählte Base-Branches beim Admission auflösen, pro Job speichern und in /status zeigen. Labels: ai:plan. Abhängig von: #1565, #1566, #1567. Status: Plan-Reihenfolge #1565, #1566, #1567.
- [ ] #1550 Aufgelöste Base für Worker- und PR-Review-Prompts nutzen. Labels: ai:ready. Abhängig von: #1549.
- [ ] #1551 Datei-Abhängigkeiten nur innerhalb derselben Job-Base prüfen. Labels: ai:ready. Abhängig von: #1550.
- [ ] #1552 Merge und Revert-bei-Rot an die tatsächliche PR-Base binden, ohne bestehende Prüfungen abzuschwächen. Labels: ai:ready. Abhängig von: #1551.

## 4. Credential-Kette, in dieser Reihenfolge

- [ ] #1623 Trusted YAML-Policy für Repository- und Rollen-Credentials dekodieren, ohne nicht angemeldete Repos zu verändern. Labels: ai:plan. Abhängig von: #1627, #1628, #1626. Status: Plan mit Teiltickets #1626, #1627.
- [ ] #1624 Am OpenHands-Payload-Rand pro angemeldetem Repo nur die dedizierte Identität der autorisierten Rolle durchreichen. Labels: ai:ready. Abhängig von: #1623.
- [ ] #1625 Nicht unterstützte, zeitlich begrenzte Credential-Grants abweisen, statt einen Ablauf für langlebige Tokens vorzutäuschen. Labels: ai:ready. Abhängig von: #1624.
- [ ] #1609 Opt-in-Credential-Policy pro Repository und Rolle; Publisher-, Merge- und Control-Secrets bleiben auf ForgeHands-Seite. Labels: ai:plan. Abhängig von: #1625, #1623, #1624.
- [ ] #1627 Decoder aus #1626 in die gemountete YAML-Konfiguration einbinden, ohne Env-only-Policy oder Änderung der Legacy-Routen. Labels: ai:escalate. Abhängig von: #1626. Status: Pre-Flight abgebrochen, AGENTS.md in Steps genannt, aber nicht in Files gelistet.

## 5. Scope-Kette, in dieser Reihenfolge

- [ ] #216 Scope mit dem Planer genehmigen und den ursprünglichen Worker neu starten. Labels: ai:ready prio:high. Abhängig von: #214, #215.
- [ ] #217 Issue-Worker und Reviewer melden Scope-Befunde per „Needs files“-Zeile. Labels: ai:ready prio:high. Abhängig von: #216. Status: PR #1595 gemergt, Issue offen.
- [ ] #218 Scope-Anfragen-Ergebnisse dokumentieren und als Metrik zählen (requested, extended, blocked). Labels: ai:ready prio:high. Abhängig von: #217. Status: PR #1597 gemergt, Issue offen.
- [ ] #79 Scope-Anfragen: Worker darf Dateien außerhalb des Tickets anfragen, ohne Runden zu verbrauchen. Labels: ai:plan prio:high. Abhängig von: #215, #213, #214, #218, #216, #217. Status: Scope-Hand-backs verbrauchen keine Runde mehr; Epic-Abschluss prüfen.

## 6. GitOps-Kette, in dieser Reihenfolge

- [ ] #1562 Infrastruktur-Merge eines verifizierten Vorschlags getrennt vom Rollout-Ergebnis erfassen, ohne Deploy-Anfragen. Labels: ai:ready. Abhängig von: #1561, #1560, #1558, #1559. Status: PR #1593 gemergt, Issue offen.
- [ ] #1563 Externen Komodo-GitOps-Bridge-Vertrag dokumentieren und verifizieren; kein Komodo-Secret oder Rollout-Recht in ForgeHands. Labels: ai:ready. Abhängig von: #1562, #1558, #1559. Status: PR #1591 gemergt (Doku), Verifikation offen.
- [ ] #160 GitOps-Deployment verifizierter Releases: gepinnte Image-Updates als geprüfte PRs vorschlagen, Produktion nur mit Freigabe. Labels: ai:plan prio:low. Abhängig von: #1561, #1563, #1562, #1560, #159, #154, #8.
- [ ] #161 Deployment-Rückmeldung mit Health-Checks und deduplizierten Incident-Tickets schließen. Abhängig von: #160.
- [ ] #174 Ticket an explizit verifizierte Releases binden, unabhängig von Issue-Schluss und Deployment. Abhängig von: #173, #160. Status: Zyklus, Job aus veraltetem Stand.

## 7. Shadow-Kette, in dieser Reihenfolge

- [ ] #1167 Shadow-Klassifikation auswerten, bevor sie Routing, Labels oder Planer beeinflusst. Labels: ai:plan prio:low. Abhängig von: #1308, #1307.
- [ ] #1308 Shadow-Auswertung: gelieferten Klassifikator gegen Intake-Regeln messen und Empfehlung berichten, ohne Routing. Labels: ai:ready prio:low. Abhängig von: #1307, #1306, #1166. Status: PR #1596 gemergt, Issue offen.

## 8. Eigenständige Tickets (ohne offene Abhängigkeit)

- [ ] #1622 Scoped Operator-RBAC mit optionalem OIDC, standardmäßig verweigert, mit Repo-Scopes und Audit.
- [ ] #1621 Audit-Ledger mit Hash-Kette und externen signierten Checkpoints prüfbar machen, inklusive Offline-Verifier.
- [ ] #1620 Typisierte, deterministische Registrierung für vertrauenswürdige Workflow-Checks, ohne dynamische Imports.
- [ ] #1619 Logische Factory-Zustände und Budgets innerhalb einer Instanz trennen, mit Factory-ID und Repo-Zuordnung.
- [ ] #1618 Wiederverwendbare, versionierte Factory-Profile aus Operator-YAML mit erklärbarem Dry-Run auflösen.
- [ ] #1617 Dokumentationsdrift bei geänderten Pfaden per Mapping prüfen, zunächst nur als Report.
- [ ] #1616 Versionierte Repo-Engineering-Verträge als additive Policy validieren, von vertrauenswürdiger Basis aufgelöst.
- [ ] #1615 AGENTS.md-Pflege als standardmäßig deaktivierter, reviewpflichtiger Vorschlag aus verifizierten Repo-Signalen.
- [ ] #1613 Reviewer-Spezialisten (Architektur, Vertrag, Test) nach deterministischer Risikopolicy auswählen und Slots begrenzen.
- [ ] #1612 Opt-in deterministische Git-Auslieferung für normale Implementierungs-PRs: Branch, Commit, Push und Draft-PR durch ForgeHands.
- [ ] #1611 Pro Run gekapselte, bereinigte Testdienste aus freigegebenen Vorlagen bereitstellen, ohne Produktionsdaten oder Host-Socket.
- [ ] #1610 Pro registriertem Run eine dedizierte, flüchtige OpenHands-Sandbox mit eigenem Dateisystem, Netz und Limits anfordern.
- [ ] #1502 Release-Tickets über die Forge-Instanz routen, die das Repository hostet, statt immer Instanz default.
- [ ] #1503 Alten RC-Release-Pfad (FORGEHANDS_RC_TAG_TOKEN, rc-confirm-rollout) nach einem Live-Release über das Label entfernen.
- [ ] #1504 Entscheiden, ob die Hotfix-Veröffentlichung über ForgeHands läuft, sonst Ticket schließen.
- [ ] #1294 Read-only-Ticket-Katalog: teilweise Ablösung älterer Anforderungen durch belegte spätere Entscheidungen erkennen.

## 9. Release- und Hotfix-Kette (geparkt), in dieser Reihenfolge

- [ ] #18 Base-Branch pro Ticket: Läufe, Reviews und Merge-Regeln gegen Release-Branches statt nur gegen den Default-Branch. Labels: ai:parked ai:plan prio:low. Abhängig von: #1549, #1550, #1551, #1552, #9. Status: Plan-Reihenfolge der Teilaufgaben.
- [ ] #19 Hotfix-Ticket legt den Release-Branch an und endet in einem Patch-Release aus diesem Branch. Labels: ai:parked prio:low. Abhängig von: #18.
- [ ] #21 Hotfix: Release-Branches nehmen nur Fixes an, mit Vorprüfung und Review-Regeln für release/* PRs. Labels: ai:parked prio:low. Abhängig von: #18.
- [ ] #20 Hotfix: Forward-Port-PR, damit ein in den Release-Branch gemergter Fix auch auf den Default-Branch kommt. Labels: ai:parked prio:low. Abhängig von: #19.
- [ ] #22 Release-Plan: ai:release-plan schlägt Features im Thema und Limit vor. Labels: ai:parked prio:low. Abhängig von: #21, #9.
- [ ] #23 Release-Plan: angehakte Features werden Tickets mit dem Versions-Milestone. Labels: ai:parked prio:low. Abhängig von: #22.
- [ ] #24 Release-Plan: ein abgeschlossener Plan eröffnet sein Release-Ticket. Labels: ai:parked prio:low. Abhängig von: #23.

## 10. Geparkte und offene Pläne, Ideen und Experimente

- [ ] #175 Authentifiziertes Entscheidungs-Postfach mit fortsetzbarem Workflow; blockierte Issues sind genau einmal lösbar. Labels: ai:plan. Abhängig von: #1570, #1571, #1572, #1573, #444 bis #449. Status: Plan, beginnt mit #1570.
- [ ] #183 Deterministische Risikoklassifikation mit risikobasierten Qualitätstoren, Regeln dürfen nur verschärfen. Labels: ai:plan. Abhängig von: #459, #451 bis #458, #450. Status: Plan-Reihenfolge beginnt mit #450.
- [ ] #458 Zusätzliche Risiko-Gates nur im Modus enforced erzwingen, ohne bestehende Merge-Prüfungen zu umgehen. Labels: ai:blocked ai:plan. Abhängig von: #1554, #1557, #1556, #1555, #1388, #1389, #1384, #1387, #1386, #1385, #457. Status: Epic bleibt offen, letzter Replan verbraucht.
- [ ] #459 Rollout und Rollback von advisory zu enforced Risiko-Gates dokumentieren. Labels: ai:ready. Abhängig von: #458. Status: PR #1592 gemergt, Issue offen.
- [ ] #314 Token- und Kosten pro Lauf im Ledger speichern und im Dashboard zeigen. Labels: ai:blocked ai:plan. Abhängig von: #322, #321, #320. Status: Planer hat keine Sub-Issues angelegt.
- [ ] #162 Optionalen Chief-of-Staff-Agenten für Entscheidungs-Triage als ADR mit Zuständigkeiten und Policy entwerfen. Labels: ai:plan. Abhängig von: #175, #107.
- [ ] #200 GET /api/queue: Startreihenfolge eines Repositories mit Gründen. Labels: ai:blocked ai:plan. Abhängig von: #831, #832, #833, #830, #199, #104. Status: Planer hat keine Sub-Issues angelegt.
- [ ] #201 Dashboard-Tab Warteschlange mit Repository-Auswahl und Prioritätsänderung (mit Control-Token). Labels: ai:plan. Abhängig von: #200, #107.
- [ ] #173 Abhängigkeits-Blocker und Zyklen in Status und Metriken für Operatoren sichtbar machen. Labels: ai:blocked ai:parked prio:low. Abhängig von: #1366, #172, #104. Status: Issue stalled, Mensch soll prüfen.
- [ ] #168 Projektwissen für Planer-Läufe opt-in über PROJECT_KNOWLEDGE_SOURCES mit Revisions-Herkunft aufnehmen. Labels: ai:blocked ai:parked prio:low. Abhängig von: #167. Status: geparkt wegen Token-Bremse.
- [ ] #169 Projektwissen auch an Worker und Reviewer geben, pro Start frisch geladen. Abhängig von: #168. Status: bis Roadmap-Phase 4 zurückgestellt.
- [ ] #156 Versioniertes Projektwissen (ADRs, Standards) opt-in und mit Herkunftsangabe an Agent-Läufe geben. Abhängig von: #185, #167, #168, #169. Status: Plan-Reihenfolge beginnt mit #167.
- [ ] #157 Repository-übergreifende Abhängigkeiten für Issues und Releases mit Zyklus- und Zugriffsprüfung ermöglichen. Abhängig von: #171 bis #174, #156. Status: Plan-Reihenfolge beginnt mit #171.
- [ ] #176 Versionierte Produktspezifikationen mit Anforderung-zu-Nachweis-Rückverfolgung einführen. Abhängig von: #156.
- [ ] #177 Validiertes deklaratives Workflow-Schema mit Kompatibilität zu LABEL_ROUTES definieren, zunächst als ADR. Abhängig von: #187.
- [ ] #178 Mehrstufige Workflows persistent mit begrenzter Parallelität und sicherer Wiederherstellung ausführen. Abhängig von: #177.
- [ ] #179 Freigegebene Produktziele in einen vorgeschlagenen Roadmap- und Backlog-Entwurf übersetzen. Abhängig von: #176.
- [ ] #181 Agenten-Profile und Modelle an reproduzierbaren, isolierten Engineering-Aufgaben mit versionierten Suiten bewerten. Abhängig von: #180, #155.
- [ ] #182 Agenten-Routen adaptiv nach gemessenen Ergebnissen und Operator-Policy wählen, zunächst im Shadow-Modus. Abhängig von: #180, #181.
- [ ] #184 Isolierte Preview-Umgebungen für Pull Requests mit begrenzter Bereinigung bereitstellen. Abhängig von: #160.
- [ ] #185 Semantische Änderungsauswirkung analysieren und betroffene Checks sowie Abhängigkeiten vorschlagen. Abhängig von: #178.
- [ ] #186 Technische Schulden durch begrenzte, belegbare Wartungsscans finden und priorisieren. Abhängig von: #182.
- [ ] #187 Fähigkeits-bewusste Ausführungs-Schnittstelle aus der OpenHands-Integration herauslösen. Abhängig von: #161.
- [ ] #189 Kontrollierte Selbstverbesserungen des Factory vorschlagen und bewerten, Übernahme nur mit Freigabe. Abhängig von: #180, #181, #182, #188.
- [ ] #155 Neues Projekt aus freigegebener Produktspezifikation anlegen, mit Dry-run, Operator-Freigabe und eigenem Provisioning-Konto. Abhängig von: #179. Status: Operator-Entscheidung 2026-12-06, Default übernommen.
- [ ] #64 Renovate Dependency Dashboard: Übersicht der Updates, kein Arbeitsticket.

## 11. Epics

- [ ] #1608 Prüfbares Audit und scoped Operator-Zugriff (Checkpoints, RBAC, optional OIDC).
- [ ] #1607 Wiederverwendbare Profile und begrenzte Factory-Scopes, mit Extension-Registrierung ohne Marktplatz.
- [ ] #1606 Repository-Wissen und Verträge pflegen (AGENTS.md-Pflege, Engineering-Verträge, Doku-Prüfungen) auf gepinnten Eingaben.
- [ ] #1605 Ausführung und Testressourcen isolieren (Rollen-Credentials, Run-Sandbox, Testdienste).
- [ ] #1604 Qualitätssicherung mit Evidenz ausbauen (Exact-Head-CI, risikobasierte Spezialisten-Panels, Modellfamilien-Trennung).
- [ ] #502 Lauf-Historie mit kompakten, redigierten Digests, die Agenten bei Bedarf lesen. Labels: prio:high.
- [ ] #313 Weniger Review-Runden und begrenzter Token-Verbrauch. Labels: ai:plan. Abhängig von: #502.
- [ ] #198 Ticket-Prioritäten und sichtbare Warteschlange pro Repository. Labels: ai:plan. Abhängig von: #200, #201, #199.
- [ ] #17 Release-Planung: ein Plan-Ticket schlägt Features im Thema und Limit vor, bis das Release-Ticket entsteht. Labels: prio:low. Abhängig von: #24, #23, #22.
- [ ] #16 Hotfixes für released Versionen über Release-Branches ausliefern und auf den Default-Branch zurückführen. Labels: prio:low. Abhängig von: #21, #20, #19, #18.
