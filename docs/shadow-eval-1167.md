# Shadow evaluation of the ticket classifier (#1308, part of #1167)

Status: the offline part is done; the live measurement is not run. The recommendation is at the end.

## What was measured

The runner `tools/shadow-eval/run.ts` loads the frozen corpus `tools/shadow-eval/cases.json` (18 synthetic cases: 7 direct, 7 epic, 4 ambiguous) and applies the existing pre-flight rules as the baseline. The rules are `ticketViolations` and `splitViolations` from `src/agent/preflight.ts`, with the pinned blocking rules `[2, 3]` (the default of `TICKET_PREFLIGHT_BLOCK`). A case the rules block counts as "not a direct ticket". No provider is called, nothing is sent anywhere, and no forge, queue, label or worker is touched.

Only ids, verdicts and counts are printed. Ticket text, `expected` labels and rationales are never printed.

## Revision and settings

- Corpus: `tools/shadow-eval/cases.json`, frozen by #1311 (`fa777bd0`).
- Baseline: `src/agent/preflight.ts` at master `3f3462a3` (the commit this branch starts from), `TICKET_PREFLIGHT_BLOCK=2,3`, no `exists` callback (rule 4 is not checked, since there is no checkout).

## Results (offline baseline)

| Measure | Count | Denominator | Rate |
| --- | --- | --- | --- |
| Direct cases blocked by the rules (false splits) | 7 | 7 | 1.00 |
| Epic cases not blocked by the rules (missed epics) | 0 | 7 | 0.00 |
| Ambiguous cases blocked (reported separately) | 4 | 4 | 1.00 |
| Provider attempts, abstentions, outages | 0 | 0 | not applicable |
| Latency | not applicable (no provider call) | | |
| Cost | unavailable (no provider call; not zero) | | |

Representative disagreement: every case, for example `direct-dry-run-export` ("Add a dry-run flag to the archive export command"), is blocked by rules 2 and 5. The corpus bodies are prose and have no `Steps`, `Files` or `Acceptance` sections, so the rules reject them as malformed worker tickets. The rules were written for that format, not to split direct from epic. The baseline therefore says nothing about direct versus epic on this corpus. It is not a fair baseline, and its numbers must not be read as the rules' precision.

## Why the live run is not done

- `node tools/shadow-eval/run.ts --live` refuses to run and exits 2. The #1166 shadow intake (the delivered path that should classify a ticket once) is not on master: no shadow code exists under `src/`.
- The `DecisionClient` in `src/ai/decision-client.ts` is wired only through the composition root, and no approved endpoint or credential is available. The operator declined isolated Decision access for this evaluation (`docs/decisions.md`, #1306, 2026-12-15). The live proof in #1308 therefore cannot be produced.
- Nothing was invented: no credential, endpoint, model or budget was assumed.

## Limitations

- The corpus is synthetic and frozen. Its expected labels are not adjudicated against real tickets.
- The rules block on format. A fair baseline needs the same corpus rewritten in worker-ticket format, or a rule that predicts direct versus epic. Neither exists on master.
- No measurement of the model's precision, abstention, outage rate, latency or cost exists yet.

## Recommendation

Adjust. Keep #1166 in shadow mode and do not route on it. Before any live run: deliver the #1166 shadow intake on master, the operator decides whether any Decision endpoint and budget may be used for it (#1306 declined isolated access, so this needs a new operator decision), and rewrite the corpus into a form the baseline can judge. Changing queue, labels, planner behaviour or routing needs a separate explicit decision.

## Open questions for the operator

1. Is an approved Decision endpoint and budget available for a live run, and which credential scope may it use?
2. Should the baseline be the format rules, a new direct-versus-epic rule, or no baseline?
3. Is the corpus to be re-adjudicated by a human before the live run?

## Not verified

- The live acceptance step of #1308 (`--live` against a real endpoint).
- The #1166 shadow intake behaviour, since it is not on master.
- Counterfactual planner and worker savings, which need real labelled decisions.
