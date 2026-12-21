# Offene Tickets: Todo-Liste

Stand: 2026-12-21. Alle 95 offenen Issues von `marcel/forgeHands`, nach Status gruppiert. Die Kurzfassungen stammen aus den Ticket-Texten und dem letzten Kommentar. Abhängigkeiten sind die Forgejo-Abhängigkeiten.

Korrekturen gegenüber früheren Angaben: #215 bis #218, #175, #198, #313 sind **offen**. #1580 und #1581 sind **geschlossen**. Für #217, #218 und #1308 sind die PRs schon gemergt (#1595, #1597, #1596), die Issues aber nicht geschlossen.

## Bereit (ai:ready)

- [ ] #1625 Nicht unterstützte, zeitlich begrenzte Credential-Grants abweisen, statt einen Ablauf für langlebige Tokens vorzutäuschen. Labels: ai:ready. Abhängig von: #1624. Status: kein Kommentar.
- [ ] #1624 Am OpenHands-Payload-Rand pro angemeldetem Repo nur die dedizierte Identität der autorisierten Rolle durchreichen. Labels: ai:ready. Abhängig von: #1623. Status: kein Kommentar.
- [ ] #1602 Entscheidungs-Antworten pro Entscheidungs-ID seriell prüfen und die Frist vor der Auflösung erneut prüfen. Labels: ai:ready. Abhängig von: #1601. Status: kein Kommentar.
- [ ] #1573 Bekannte Legacy- und native Blocker als reine Lese-Zeilen im Inbox zeigen. Die PR #1594 ist gemergt, das Issue ist offen. Labels: ai:ready. Abhängig von: #1570. Status: PR gemergt.
- [ ] #1572 Entscheidungs-Retries beim Dispatch erneut prüfen und ein exaktes Forge-Audit verlangen. Labels: ai:ready. Abhängig von: #1571. Status: kein Kommentar.
- [ ] #1571 Entscheidungs-Fortsetzung und eingereihten Job in einem Ledger-Schreibvorgang atomar committen. Labels: ai:ready. Abhängig von: #1570. Status: kein Kommentar.
- [ ] #1567 Persistierte Job-Basis in den /status-Zeilen ausgeben, ohne alte Ledger zu brechen. Labels: ai:ready. Abhängig von: #1566. Status: kein Kommentar.
- [ ] #1563 Externen Komodo-GitOps-Bridge-Vertrag dokumentieren und verifizieren, ohne Komodo-Secret oder Rollout-Recht in ForgeHands. Labels: ai:ready. Abhängig von: #1562, #1558, #1559. Status: PR #1591 gemergt (Doku), Verifikation offen.
- [ ] #1562 Infrastruktur-Merge eines verifizierten Vorschlags getrennt vom Rollout-Ergebnis erfassen, ohne Deploy-Anfragen. Labels: ai:ready. Abhängig von: #1561, #1560, #1558, #1559. Status: PR #1593 gemergt.
- [ ] #1552 Merge und Revert-bei-Rot an die tatsächliche PR-Base binden, ohne bestehende Prüfungen abzuschwächen. Labels: ai:ready. Abhängig von: #1551. Status: kein Kommentar.
- [ ] #1551 Datei-Abhängigkeiten nur innerhalb derselben Job-Base prüfen. Labels: ai:ready. Abhängig von: #1550. Status: kein Kommentar.
- [ ] #1550 Aufgelöste Base für Worker- und PR-Review-Prompts nutzen. Labels: ai:ready. Abhängig von: #1549. Status: kein Kommentar.
- [ ] #1308 Shadow-Auswertung: gelieferten Klassifikator gegen Intake-Regeln messen und Empfehlung berichten, ohne Routing. Labels: ai:ready prio:low. Abhängig von: #1307, #1306, #1166. Status: PR #1596 gemergt, Issue offen.
- [ ] #459 Rollout und Rollback von advisory zu enforced Risiko-Gates dokumentieren. Labels: ai:ready. Abhängig von: #458. Status: PR #1592 gemergt, Issue offen.
- [ ] #218 Scope-Anfragen-Ergebnisse dokumentieren und als Metrik zählen (requested, extended, blocked). Labels: ai:ready prio:high. Abhängig von: #217. Status: PR #1597 gemergt, Issue offen.
- [ ] #217 Issue-Worker und Reviewer melden Scope-Befunde per „Needs files“-Zeile. Labels: ai:ready prio:high. Abhängig von: #216. Status: PR #1595 gemergt, Issue offen.
- [ ] #216 Scope mit dem Planer genehmigen und den ursprünglichen Worker neu starten. Labels: ai:ready prio:high. Abhängig von: #214, #215. Status: kein Kommentar. Wartet auf #215.

## Blockiert (ai:blocked)

- [ ] #1626 Pure Decoder/Resolver für vertrauenswürdige Repo-Rollen-Policy bauen und testen, ohne Laufzeitverdrahtung. Labels: ai:blocked ai:ready. Abhängig von: keine. Status: stuck, Mensch soll entscheiden.
- [ ] #1601 Retry nur annehmen, wenn sein Lauf exakt an die persistierte Quell-Hand-back gebunden ist; keine Ersatz-Requeues. Labels: ai:blocked ai:ready. Abhängig von: keine. Status: max_iterations, Mensch soll entscheiden.
- [ ] #1566 Worker-Job-Basen vor dem Einreihen auflösen und für wartende Jobs persistieren. Labels: ai:blocked ai:ready. Abhängig von: #1565. Status: max_iterations. Teilaufgabe in PR #1598 gemergt, Rest offen (Worker-Checkout liest die Basis noch nicht).
- [ ] #215 Authentifizierte Scope-Hand-backs ohne Rundenverbrauch erfassen. Labels: ai:blocked ai:plan prio:high. Abhängig von: #519, #520, #521, #213. Status: Epic bleibt offen, letzter Replan verbraucht, Reviewer-„Not met“-Zeilen offen.
- [ ] #458 Zusätzliche Risiko-Gates nur im Modus enforced erzwingen, ohne bestehende Merge-Prüfungen zu umgehen. Labels: ai:blocked ai:plan. Abhängig von: #1554, #1557, #1556, #1555, #1388, #1389, #1384, #1387, #1386, #1385, #457. Status: Epic bleibt offen, letzter Replan verbraucht.
- [ ] #314 Token- und Kosten pro Lauf im Ledger speichern und im Dashboard zeigen. Labels: ai:blocked ai:plan. Abhängig von: #322, #321, #320. Status: Planer hat keine Sub-Issues angelegt, Epic-Review ohne Ergebnis.
- [ ] #200 GET /api/queue: Startreihenfolge eines Repositories mit Gründen. Labels: ai:blocked ai:plan. Abhängig von: #831, #832, #833, #830, #199, #104. Status: Planer hat keine Sub-Issues angelegt.
- [ ] #173 Abhängigkeits-Blocker und Zyklen in Status und Metriken für Operatoren sichtbar machen. Labels: ai:blocked ai:parked prio:low. Abhängig von: #1366, #172, #104. Status: Issue stalled, Mensch soll prüfen.
- [ ] #168 Projektwissen für Planer-Läufe opt-in über PROJECT_KNOWLEDGE_SOURCES mit Revisions-Herkunft aufnehmen. Labels: ai:blocked ai:parked prio:low. Abhängig von: #167. Status: geparkt wegen Token-Bremse.

## Planung (ai:plan)

- [ ] #1623 Trusted YAML-Policy für Repository- und Rollen-Credentials dekodieren, ohne nicht angemeldete Repos zu verändern. Abhängig von: #1627, #1628, #1626. Status: Plan mit Teiltickets #1626, #1627.
- [ ] #1614 Optionale Prüfung der Modellfamilien-Unabhängigkeit für Reviewer-Evidenz, mit Operator-Policy off/preferred/required. Abhängig von: keine. Status: Operator-Frage offen (OpenHands-Version, Antwortfeld).
- [ ] #1609 Opt-in-Credential-Policy pro Repository und Rolle; Publisher-, Merge- und Control-Secrets bleiben auf ForgeHands-Seite. Abhängig von: #1625, #1623, #1624. Status: Plan mit Teiltickets #1623, #1624.
- [ ] #1570 Veraltete oder nicht unterstützte Entscheidungs-Antworten vor dem Commit ablehnen, inklusive verzögertem Ablauf. Abhängig von: #1601, #1602, #1579, #1580, #1581. Status: Plan, aufgeteilt in #1601 und #1602.
- [ ] #1549 Ticket-gewählte Base-Branches beim Admission auflösen, pro Job speichern und in /status zeigen. Abhängig von: #1565, #1566, #1567. Status: Plan-Reihenfolge #1565, #1566, #1567.
- [ ] #1449 Ticket endet nach drei Läufen ohne PR und Kommentar mit ai:needs-human, sichtbar im Status. Abhängig von: keine. Status: Operator-Frage offen (Watchdog nach Neustart).
- [ ] #1448 Ticket-Größenprüfung vor Worker-Start, nach zwei max_iterations ein Lauf auf stärkerem Modell. Abhängig von: keine. Status: Operator-Frage offen.
- [ ] #1167 Shadow-Klassifikation auswerten, bevor sie Routing, Labels oder Planer beeinflusst. Labels: ai:plan prio:low. Abhängig von: #1308, #1307. Status: Plan-Reihenfolge #1307, #1308.
- [ ] #1166 Ticket-Klassifikation im Shadow-Modus vor dem Planer, standardmäßig aus, Provider per Konfiguration. Abhängig von: keine. Status: Operator-Frage offen (DecisionClient, Default-Schalter).
- [ ] #201 Dashboard-Tab Warteschlange mit Repository-Auswahl und Prioritätsänderung (mit Control-Token). Abhängig von: #200, #107. Status: kein Kommentar.
- [ ] #183 Deterministische Risikoklassifikation mit risikobasierten Qualitätstoren, Regeln dürfen nur verschärfen. Abhängig von: #459, #451 bis #458, #450. Status: Plan-Reihenfolge beginnt mit #450.
- [ ] #175 Authentifiziertes Entscheidungs-Postfach mit fortsetzbarem Workflow; blockierte Issues sind genau einmal lösbar. Abhängig von: #1570, #1571, #1572, #1573, #444 bis #449. Status: Plan, beginnt mit #1570.
- [ ] #162 Optionalen Chief-of-Staff-Agenten für Entscheidungs-Triage als ADR mit Zuständigkeiten und Policy entwerfen. Abhängig von: #175, #107. Status: kein Kommentar.
- [ ] #160 GitOps-Deployment verifizierter Releases: gepinnte Image-Updates als geprüfte PRs vorschlagen, Produktion nur mit Freigabe. Abhängig von: #1561, #1563, #1562, #1560, #159, #154, #8. Status: Operator-Voraussetzungen #1558, #1559.
- [ ] #18 Base-Branch pro Ticket: Läufe, Reviews und Merge-Regeln gegen Release-Branches statt nur gegen den Default-Branch. Labels: ai:parked ai:plan prio:low. Abhängig von: #1549, #1550, #1551, #1552, #9. Status: Plan-Reihenfolge der Teilaufgaben.

## Warten auf den Operator (needs:operator)

- [ ] #1559 Operator: GitOps-Bridge-Zugangsdaten für nicht-produktive Prüfung bereitstellen, im Bridge-Secret-Store. Abhängig von: keine.
- [ ] #1558 Operator: Deployment-Repository schützen und Komodo-Trigger einschränken, mit Mensch-Review und Mensch-Merge. Abhängig von: keine.

## Ohne Label oder geparkt

- [ ] #1627 Decoder aus #1626 in die gemountete YAML-Konfiguration einbinden, ohne Env-only-Policy oder Änderung der Legacy-Routen. Labels: ai:escalate. Abhängig von: #1626. Status: Pre-Flight abgebrochen, AGENTS.md in Steps genannt, aber nicht in Files gelistet.
- [ ] #1622 Scoped Operator-RBAC mit optionalem OIDC, standardmäßig verweigert, mit Repo-Scopes und Audit. Abhängig von: keine.
- [ ] #1621 Audit-Ledger mit Hash-Kette und externen signierten Checkpoints prüfbar machen, inklusive Offline-Verifier. Abhängig von: keine.
- [ ] #1620 Typisierte, deterministische Registrierung für vertrauenswürdige Workflow-Checks, ohne dynamische Imports. Abhängig von: keine.
- [ ] #1619 Logische Factory-Zustände und Budgets innerhalb einer Instanz trennen, mit Factory-ID und Repo-Zuordnung. Abhängig von: keine.
- [ ] #1618 Wiederverwendbare, versionierte Factory-Profile aus Operator-YAML mit erklärbarem Dry-Run auflösen. Abhängig von: keine.
- [ ] #1617 Dokumentationsdrift bei geänderten Pfaden per Mapping prüfen, zunächst nur als Report. Abhängig von: keine.
- [ ] #1616 Versionierte Repo-Engineering-Verträge als additive Policy validieren, von vertrauenswürdiger Basis aufgelöst. Abhängig von: keine.
- [ ] #1615 AGENTS.md-Pflege als standardmäßig deaktivierter, reviewpflichtiger Vorschlag aus verifizierten Repo-Signalen. Abhängig von: keine.
- [ ] #1613 Reviewer-Spezialisten (Architektur, Vertrag, Test) nach deterministischer Risikopolicy auswählen und Slots begrenzen. Abhängig von: keine.
- [ ] #1612 Opt-in deterministische Git-Auslieferung für normale Implementierungs-PRs: Branch, Commit, Push und Draft-PR durch ForgeHands. Abhängig von: keine.
- [ ] #1611 Pro Run gekapselte, bereinigte Testdienste aus freigegebenen Vorlagen bereitstellen, ohne Produktionsdaten oder Host-Socket. Abhängig von: keine.
- [ ] #1610 Pro registriertem Run eine dedizierte, flüchtige OpenHands-Sandbox mit eigenem Dateisystem, Netz und Limits anfordern. Abhängig von: keine.
- [ ] #1502 Release-Tickets über die Forge-Instanz routen, die das Repository hostet, statt immer Instanz default. Abhängig von: keine.
- [ ] #1503 Alten RC-Release-Pfad (FORGEHANDS_RC_TAG_TOKEN, rc-confirm-rollout) nach einem Live-Release über das Label entfernen. Abhängig von: keine.
- [ ] #1504 Entscheiden, ob die Hotfix-Veröffentlichung über ForgeHands läuft, sonst Ticket schließen. Abhängig von: keine.
- [ ] #1294 Read-only-Ticket-Katalog: teilweise Ablösung älterer Anforderungen durch belegte spätere Entscheidungen erkennen. Abhängig von: keine.
- [ ] #189 Kontrollierte Selbstverbesserungen des Factory vorschlagen und bewerten, Übernahme nur mit Freigabe. Abhängig von: #180, #181, #182, #188.
- [ ] #187 Fähigkeits-bewusste Ausführungs-Schnittstelle aus der OpenHands-Integration herauslösen. Abhängig von: #161.
- [ ] #186 Technische Schulden durch begrenzte, belegbare Wartungsscans finden und priorisieren. Abhängig von: #182.
- [ ] #185 Semantische Änderungsauswirkung analysieren und betroffene Checks sowie Abhängigkeiten vorschlagen. Abhängig von: #178.
- [ ] #184 Isolierte Preview-Umgebungen für Pull Requests mit begrenzter Bereinigung bereitstellen. Abhängig von: #160.
- [ ] #182 Agenten-Routen adaptiv nach gemessenen Ergebnissen und Operator-Policy wählen, zunächst im Shadow-Modus. Abhängig von: #180, #181.
- [ ] #181 Agenten-Profile und Modelle an reproduzierbaren, isolierten Engineering-Aufgaben mit versionierten Suiten bewerten. Abhängig von: #180, #155.
- [ ] #179 Freigegebene Produktziele in einen vorgeschlagenen Roadmap- und Backlog-Entwurf übersetzen. Abhängig von: #176.
- [ ] #178 Mehrstufige Workflows persistent mit begrenzter Parallelität und sicherer Wiederherstellung ausführen. Abhängig von: #177.
- [ ] #177 Validiertes deklaratives Workflow-Schema mit Kompatibilität zu LABEL_ROUTES definieren, zunächst als ADR. Abhängig von: #187.
- [ ] #176 Versionierte Produktspezifikationen mit Anforderung-zu-Nachweis-Rückverfolgung einführen. Abhängig von: #156.
- [ ] #174 Ticket an explizit verifizierte Releases binden, unabhängig von Issue-Schluss und Deployment. Abhängig von: #173, #160. Status: Zyklus, Job aus veraltetem Stand.
- [ ] #169 Projektwissen auch an Worker und Reviewer geben, pro Start frisch geladen. Abhängig von: #168. Status: bis Roadmap-Phase 4 zurückgestellt.
- [ ] #161 Deployment-Rückmeldung mit Health-Checks und deduplizierten Incident-Tickets schließen. Abhängig von: #160.
- [ ] #157 Repository-übergreifende Abhängigkeiten für Issues und Releases mit Zyklus- und Zugriffsprüfung ermöglichen. Abhängig von: #171 bis #174, #156. Status: Plan-Reihenfolge beginnt mit #171.
- [ ] #156 Versioniertes Projektwissen (ADRs, Standards) opt-in und mit Herkunftsangabe an Agent-Läufe geben. Abhängig von: #185, #167, #168, #169. Status: Plan-Reihenfolge beginnt mit #167.
- [ ] #155 Neues Projekt aus freigegebener Produktspezifikation anlegen, mit Dry-run, Operator-Freigabe und eigenem Provisioning-Konto. Abhängig von: #179. Status: Operator-Entscheidung 2026-12-06, Default übernommen.
- [ ] #64 Renovate Dependency Dashboard: Übersicht der Updates, kein Arbeitsticket.
- [ ] #24 Release-Plan: ein abgeschlossener Plan eröffnet sein Release-Ticket. Labels: ai:parked prio:low. Abhängig von: #23.
- [ ] #23 Release-Plan: angehakte Features werden Tickets mit dem Versions-Milestone. Labels: ai:parked prio:low. Abhängig von: #22.
- [ ] #22 Release-Plan: ai:release-plan schlägt Features im Thema und Limit vor. Labels: ai:parked prio:low. Abhängig von: #21, #9.
- [ ] #21 Hotfix: Release-Branches nehmen nur Fixes an, mit Vorprüfung und Review-Regeln für release/* PRs. Labels: ai:parked prio:low. Abhängig von: #18.
- [ ] #20 Hotfix: Forward-Port-PR, damit ein in den Release-Branch gemergter Fix auch auf den Default-Branch kommt. Labels: ai:parked prio:low. Abhängig von: #19.
- [ ] #19 Hotfix-Ticket legt den Release-Branch an und endet in einem Patch-Release aus diesem Branch. Labels: ai:parked prio:low. Abhängig von: #18.

## Epics

- [ ] #1608 Prüfbares Audit und scoped Operator-Zugriff (Checkpoints, RBAC, optional OIDC).
- [ ] #1607 Wiederverwendbare Profile und begrenzte Factory-Scopes, mit Extension-Registrierung ohne Marktplatz.
- [ ] #1606 Repository-Wissen und Verträge pflegen (AGENTS.md-Pflege, Engineering-Verträge, Doku-Prüfungen) auf gepinnten Eingaben.
- [ ] #1605 Ausführung und Testressourcen isolieren (Rollen-Credentials, Run-Sandbox, Testdienste).
- [ ] #1604 Qualitätssicherung mit Evidenz ausbauen (Exact-Head-CI, risikobasierte Spezialisten-Panels, Modellfamilien-Trennung).
- [ ] #502 Lauf-Historie mit kompakten, redigierten Digests, die Agenten bei Bedarf lesen. Labels: prio:high.
- [ ] #313 Weniger Review-Runden und begrenzter Token-Verbrauch. Labels: ai:plan. Abhängig von: #502.
- [ ] #198 Ticket-Prioritäten und sichtbare Warteschlange pro Repository. Labels: ai:plan. Abhängig von: #200, #201, #199. Status: Planer hat keine Sub-Issues angelegt.
- [ ] #79 Scope-Anfragen: Worker darf Dateien außerhalb des Tickets anfragen, ohne Runden zu verbrauchen. Labels: ai:plan prio:high. Abhängig von: #215, #213, #214, #218, #216, #217. Status: Backlog-Check auf master, Scope-Hand-backs verbrauchen keine Runde mehr.
- [ ] #17 Release-Planung: ein Plan-Ticket schlägt Features im Thema und Limit vor, bis das Release-Ticket entsteht. Labels: prio:low. Abhängig von: #24, #23, #22.
- [ ] #16 Hotfixes für released Versionen über Release-Branches ausliefern und auf den Default-Branch zurückführen. Labels: prio:low. Abhängig von: #21, #20, #19, #18.
