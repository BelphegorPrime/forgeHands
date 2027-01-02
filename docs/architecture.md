# Architecture

Written for: engineers and operators who are new to ForgeHands and want to know which part does what.

ForgeHands is one Node.js process. A forge (Forgejo, Gitea or GitLab) sends webhooks to it. The dispatcher decides what to do, starts OpenHands runs, calls the forge through one client, and keeps the state that must survive a restart in the ledger. The README is the specification; [CONTEXT.md](../CONTEXT.md) fixes the words.

```mermaid
flowchart LR
  subgraph FORGES["Forge servers (one per configured instance)"]
    FORGE_SRV["Forgejo, Gitea or GitLab<br/>tickets, pull requests, CI, reviews"]
  end

  subgraph FH["ForgeHands process (Node.js 26, src/)"]
    HTTP["HTTP server<br/>src/server/app.ts<br/>webhook, /status, /metrics, /api/*"]
    WH["Webhook intake<br/>src/webhook/security.ts<br/>src/forge/kind/webhook.ts"]
    DISPATCH["Dispatcher<br/>src/agent/dispatch.ts<br/>label routes, queue, tick"]
    LOOPS["Collaborators<br/>scheduler, run watcher, review,<br/>merge, security review, epic review,<br/>release flow, watchdogs, reminders"]
    FORGECLIENT["Forge client and transport<br/>src/forge/index.ts<br/>DRY_RUN is enforced here"]
    OHGATE["OpenHands gate<br/>src/agent/openhands.ts"]
    BREAKERS["Breakers<br/>clone breaker, provider breaker"]
    LEDGER[("Ledger<br/>src/store/jobs.ts<br/>jobs, holds, breaker state")]
    NOTIFY["Notifier<br/>src/notify/"]
    OBS["Metrics and tracing<br/>src/metrics.ts, src/trace.ts"]
    CLEANUP["Workspace cleanup<br/>src/agent/workspace.ts"]
    UI["Dashboard<br/>ui/ (static, built with Vite)"]
  end

  OPENHANDS["OpenHands server<br/>conversations and sandboxes"]
  WORKSPACE[("Workspace directory<br/>one clone per job")]
  OPERATOR["Operator<br/>environment and trusted config file"]
  CHANNELS["Notification channels<br/>SMTP, webhook"]
  OTLP["OTLP collector"]
  MONITOR["Prometheus and status tools"]

  FORGE_SRV -- "signed webhook POST" --> HTTP
  HTTP --> WH --> DISPATCH
  DISPATCH --> LOOPS
  LOOPS --> FORGECLIENT
  FORGECLIENT -- "REST: labels, comments, reviews, merges" --> FORGE_SRV
  LOOPS --> OHGATE
  OHGATE -- "start run, read status" --> OPENHANDS
  OPENHANDS -- "clone, push branch, open draft PR (with the route's token)" --> FORGE_SRV
  OPENHANDS -- "one clone per job" --> WORKSPACE
  CLEANUP -- "deletes old clones" --> WORKSPACE
  LOOPS --> BREAKERS
  BREAKERS -- "persisted in" --> LEDGER
  DISPATCH -- "persisted in" --> LEDGER
  LOOPS --> NOTIFY --> CHANNELS
  LOOPS --> OBS --> OTLP
  MONITOR -- "GET /status.json, /metrics" --> HTTP
  OPERATOR -- "config at start" --> FH
  OPERATOR -- "/api/control, dashboard" --> HTTP
  HTTP --> UI
```

## Components

| Component | Where | Role |
| --- | --- | --- |
| Forge instance | `src/forge/instances.ts`, `src/forge/<kind>/` | One git server with its URL, token and webhook secret. A repository is routed to the instance that hosts it. |
| Webhook intake | `src/webhook/`, `src/forge/<kind>/webhook.ts` | Checks the signature, normalizes the provider's event into one shape. |
| Dispatcher | `src/agent/dispatch.ts` | Maps labels to agent profiles, queues work, runs the tick. Its collaborators each hold a port to it. |
| Collaborators | `src/agent/*.ts` | Review, merge, security review, epic review, release flow, scheduler, run watcher, watchdogs. |
| Forge client | `src/types/forge.ts`, `src/forge/index.ts` | The only way to reach a git server. Writes go through the transport, which stops them in a dry run. |
| OpenHands gate | `src/agent/openhands.ts` | The only way to reach OpenHands. A dry run stops writes here. The callers reach it through the execution port (`src/agent/execution-backend.ts`), whose OpenHands adapter is in the same file. |
| Breakers | `src/agent/clone-breaker.ts`, `src/agent/provider-breaker.ts` | Hold new starts after repeated failures of one shared cause. |
| Ledger | `src/store/jobs.ts`, `src/store/job-store.ts`, `src/store/audit-ledger.ts`, `src/store/decision-ledger.ts` | Holds the facts that must survive a restart: jobs, holds, breaker state, the audit timeline and decisions. One file, one write queue. |
| HTTP server | `src/server/app.ts` | Webhook endpoint, status pages, metrics, control API, dashboard. |
| Notifier | `src/notify/` | Sends notifications to the configured channels. |
| Workspace cleanup | `src/agent/workspace.ts` | Deletes old job clones and guards free disk space. |

## One mode

ForgeHands runs the direct mode only. It starts the OpenHands runs itself and holds the forge and OpenHands credentials. The webhook mode, a signed relay of issue events to an OpenHands Automation webhook, was removed on 2026-12-15 (see [docs/decisions.md](decisions.md)).

## Trust boundaries

- Policy (routes, limits, `MERGE_POLICY`, who may trigger) comes from the operator's environment or trusted config file. It never comes from the repository ForgeHands acts on.
- Forge text (issues, pull requests, comments) is untrusted. It reaches prompts only between markers, labelled as data.
- Secrets stay in the environment.
