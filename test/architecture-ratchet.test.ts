// Architecture ratchet: the module boundaries that the service split relies on. Each rule lists today's violations exactly. A new violation
// fails the test, and so does a listed one that no longer exists, so the lists only shrink. A change that fixes one removes its entry.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { test } from 'node:test';

interface Edge {
  to: string;
  typeOnly: boolean;
}

// Every .ts file under src/, as a forward-slash path from the repository root.
function sources(dir = 'src'): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path.split('\\').join('/')] : [];
  });
}

const files = sources();
const text = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));

// Relative imports, re-exports and dynamic imports. A statement counts as type-only when it says `import type` or names only `type`
// specifiers, because the compiler erases it.
function edgesOf(file: string): Edge[] {
  const source = text.get(file) ?? '';
  const out: Edge[] = [];
  const add = (spec: string, typeOnly: boolean) => {
    const to = posix.join(posix.dirname(file), spec);
    if (text.has(to)) out.push({ to, typeOnly });
  };
  const statement = /\b(?:import|export)\s+(type\s+)?([^;]*?)\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g;
  for (const match of source.matchAll(statement)) {
    const clause = match[2].trim();
    const named = /^\{([\s\S]*)\}$/.exec(clause)?.[1];
    const onlyTypes =
      named !== undefined &&
      named
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .every((item) => item.startsWith('type '));
    add(match[3], Boolean(match[1]) || onlyTypes);
  }
  for (const match of source.matchAll(/\bimport\s+['"](\.{1,2}\/[^'"]+)['"]/g)) add(match[1], false);
  for (const match of source.matchAll(/\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) add(match[1], false);
  return out;
}

const edges = new Map(files.map((file) => [file, edgesOf(file)]));

// Each rule returns "from -> to" lines. The test compares them with the list it expects.
function arrows(select: (file: string) => boolean, pick: (edge: Edge) => boolean, from = files): string[] {
  return from
    .filter(select)
    .flatMap((file) => (edges.get(file) ?? []).filter(pick).map((edge) => `${file} -> ${edge.to}`))
    .sort();
}

test('the ledger in src/store does not import src/agent, except the known edge', () => {
  // The limit record types live in agent/control-limits.ts; moving them into the ledger contract is step 4 of the split.
  assert.deepEqual(
    arrows(
      (file) => file.startsWith('src/store/'),
      (edge) => edge.to.startsWith('src/agent/'),
    ),
    ['src/store/job-store.ts -> src/agent/control-limits.ts'],
  );
});

test('the shared types in src/types.ts and src/types/ import no domain module, except the known edges', () => {
  // Shared types must not pull in the modules that use them. Each listed edge moves to its owner in the split (step 1 of the migration).
  // src/utils/ holds leaf helpers and is not a domain module.
  assert.deepEqual(
    arrows(
      (file) => file === 'src/types.ts' || file.startsWith('src/types/'),
      (edge) => !edge.to.startsWith('src/types') && !edge.to.startsWith('src/utils/'),
    ),
    [],
  );
});

test('nothing outside src/agent imports the agent bot shim; the naming lives in src/utils/bot-rules.ts', () => {
  // Bot naming was in src/agent/bot.ts, so notify, webhook and release reached into the agent for a leaf function (step 2 of the migration).
  // The shim stays for the agent's own imports; a new importer outside the agent fails here.
  assert.deepEqual(
    arrows(
      (file) => !file.startsWith('src/agent/'),
      (edge) => edge.to === 'src/agent/bot.ts',
    ),
    [],
  );
});

test('only the forge composition and the known call sites create a transport or a forge', () => {
  // Forge clients are built in src/forge/ and at the composition roots. Anywhere else, a call site bypasses the wiring that enforces
  // DRY_RUN and the forge boundary (AGENTS.md). Counts are per file, so a second call in a listed file also fails.
  const CALL = /\bcreate(?:Transport|Forge)\(/g;
  const found = new Map<string, number>();
  for (const file of files) {
    if (file.startsWith('src/forge/')) continue;
    const count = [...(text.get(file) ?? '').matchAll(CALL)].length;
    if (count > 0) found.set(file, count);
  }
  assert.deepEqual(Object.fromEntries([...found].sort()), {
    'src/agent/dispatch.ts': 2,
    'src/agent/merge.ts': 2,
    'src/agent/remind.ts': 2,
    'src/index.ts': 2,
    'src/server/app.ts': 2,
  });
});

test('runtime imports between src modules form no cycle, except the known prompt pair', () => {
  // Type-only imports are erased and cannot make a runtime cycle, so they are left out of the graph.
  const graph = new Map(
    files.map((file) => [file, (edges.get(file) ?? []).filter((edge) => !edge.typeOnly).map((edge) => edge.to)]),
  );
  assert.deepEqual(
    cyclicComponents(graph)
      .map((component) => component.sort().join(' <-> '))
      .sort(),
    ['src/agent/epic-managed-prompt.ts <-> src/agent/prompt.ts'],
  );
});

test('the dispatcher keeps the number of modules it imports while it is being split', () => {
  // Dispatch is the hub the split takes apart. Each new import is a new dependency on the hub, so the count is pinned to today's value.
  // A change that removes an import lowers the number here in the same commit.
  // 63: the OpenHands gate moved out, and the dispatcher now imports its module (step 4).
  // 61: the review intake (#1424) moved out with its crypto, marker and evidence imports; the dispatcher imports its module.
  // 60: the admission (#1422) moved out with the operator and route imports; the dispatcher imports its module.
  // 61: the collaborators are built in composition.ts (#1420), which the dispatcher imports.
  // 62: the run observer port (run-lifecycle.ts, #1423) is imported by the dispatcher.
  // 64: the push and body-edit reviews moved to push-review.ts; the dispatcher imports it and re-exports namesOnlyBody.
  // 65: the operator inbox refresh moved to operator-inbox-refresh.ts.
  // 66: the comment restarts and planner answers moved to comment-restarts.ts.
  // 66 again: the epic review request and start moved to epic-review.ts, and their plan-completion import moved with them.
  // 67: the dispatch pass moved to dispatch-pass.ts.
  // 68: the loop's timers and tick moved to dispatch-loop.ts.
  // 69: the round budget and the route choice moved to round-budget.ts.
  // 70: the operator's control writes moved to control-changes.ts (the CI outcome handlers kept the count at 69).
  // 71: the closed-issue step moved to closed-issues.ts.
  // 72: the planner history helpers moved to planner-history.ts.
  // 73: the operator-ticket intake moved to operator-tickets.ts, and the clone breaker wrappers to clone-breaker-port.ts (their import of the
  // notification texts left the dispatcher, so the count holds).
  // 74: the end-to-end quiesce moved to e2e-quiesce.ts.
  // 75: the label tracking moved to label-tracking.ts.
  // 76: the same-commit review and its identity checks moved to same-head-review.ts.
  // 77: the port helper livePorts (./live-ports.ts) is imported for the constructor's port wiring.
  // Still 77: the human takeover and the planner's pull end moved out (two imports added, two no longer needed).
  // 78: the open dependencies and the operator waits moved to dependency-waits.ts.
  // 79: the reviewer's approval moved to approval.ts.
  // 77: the scope-evidence predicate moved to DeliveryCheck, and the imports only it used are gone.
  // 78: the audit of a delivery (delivery-audit.ts) and the job origins (job-origins.ts) moved out; the audit helper import went with them.
  // 77: the callers go directly to the owning services; the unused hotfix-worker import is gone.
  assert.equal(edges.get('src/agent/dispatch.ts')?.length, 77);
});

test('outside the store and the composition root, the JobStore class is imported only by the listed modules; the others take a ledger port', () => {
  // The whole JobStore is one class with every ledger member. A module that names it can reach all of them, so the ledger cannot be split.
  // Each module lists the port it needs instead (JobLedger in job-store.ts, and the narrower ports that step 1 of the split adds). The list
  // is today's importers: a new one fails here, and a module that moves to a port leaves the list in the same commit.
  const NAMED = /import\s+(?:type\s+)?\{[^}]*\bJobStore\b[^}]*\}\s+from\s+'[^']*(?:job-store|jobs)\.ts'/;
  const importers = files
    .filter((file) => !file.startsWith('src/store/') && file !== 'src/runtime/services.ts')
    .filter((file) => NAMED.test(text.get(file) ?? ''))
    .sort();
  assert.deepEqual(importers, [
  'src/agent/approval.ts',
  'src/agent/attempt-analytics.ts',
  'src/agent/attempt-outcomes.ts',
  'src/agent/branch-refresh.ts',
  'src/agent/ci-outcome.ts',
  'src/agent/clone-breaker.ts',
  'src/agent/closed-issues.ts',
  'src/agent/comment-restarts.ts',
  'src/agent/control-changes.ts',
  'src/agent/control-limits.ts',
  'src/agent/control-priority.ts',
  'src/agent/control.ts',
  'src/agent/delivery-audit.ts',
  'src/agent/delivery.ts',
  'src/agent/dependency-waits.ts',
  'src/agent/dispatch-loop.ts',
  'src/agent/dispatch-pass.ts',
  'src/agent/dispatch.ts',
  'src/agent/e2e-quiesce.ts',
  'src/agent/epic-close-hold.ts',
  'src/agent/epic-gaps.ts',
  'src/agent/epic-review.ts',
  'src/agent/epic-sweep.ts',
  'src/agent/handback.ts',
  'src/agent/human-takeover.ts',
  'src/agent/idle-blockers.ts',
  'src/agent/idle.ts',
  'src/agent/label-tracking.ts',
  'src/agent/merge.ts',
  'src/agent/merged-tickets.ts',
  'src/agent/nudge.ts',
  'src/agent/operator-tickets.ts',
  'src/agent/planner-history.ts',
  'src/agent/preflight.ts',
  'src/agent/priority.ts',
  'src/agent/provider-breaker.ts',
  'src/agent/pull-end.ts',
  'src/agent/push-review.ts',
  'src/agent/queue.ts',
  'src/agent/recurring.ts',
  'src/agent/remind.ts',
  'src/agent/revert-keeper.ts',
  'src/agent/review-sweep.ts',
  'src/agent/root-age.ts',
  'src/agent/round-budget.ts',
  'src/agent/run-watcher.ts',
  'src/agent/scheduler.ts',
  'src/agent/scope-handback.ts',
  'src/agent/security-review.ts',
  'src/agent/ticket-cleanup.ts',
  'src/agent/wait-keeper.ts',
  'src/agent/workspace.ts',
  'src/e2e/controller.ts',
  'src/metrics.ts',
  'src/notify/digest.ts',
  'src/release/hotfix/forward-handoff.ts',
  'src/release/plan-agent.ts',
  'src/server/factory.ts',
  'src/server/status.ts',
  'src/server/status/breakers.ts',
  'src/server/status/inputs.ts',
  'src/server/status/jobs.ts',
  'src/server/status/tiers.ts',
  ]);
});

// Tarjan's strongly connected components; only the components with more than one module are cycles.
function cyclicComponents(graph: Map<string, string[]>): string[][] {
  let counter = 0;
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const out: string[][] = [];
  const visit = (node: string): void => {
    order.set(node, counter);
    low.set(node, counter);
    counter++;
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) ?? []) {
      if (!order.has(next)) {
        visit(next);
        low.set(node, Math.min(low.get(node)!, low.get(next)!));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, order.get(next)!));
      }
    }
    if (low.get(node) === order.get(node)) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      if (component.length > 1) out.push(component);
    }
  };
  for (const node of graph.keys()) if (!order.has(node)) visit(node);
  return out;
}

test('the hotfix tools and the record writer call the forge only through Forge methods; the other tools are listed until they move', () => {
  // A raw Forgejo API path or token header in a tool bypasses the Forge (AGENTS.md). Git's own token header is a git operation, not an API call.
  const RAW = /\/api\/v1\/|authorization: 'token |'token ' \+ |Authorization: 'token /i;
  const tools = (dir = 'tools'): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? tools(path) : path.endsWith('.ts') ? [path.split('\\').join('/')] : [];
    });
  const raw = tools()
    .filter((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .some((line) => RAW.test(line) && !line.includes('GIT_CONFIG_VALUE')),
    )
    .sort();
  // Listed: the release-candidate and npm tools, which still build their own API paths. Each one that moves leaves this list.
  assert.deepEqual(raw, [
    'tools/npm-post-publication-forgejo.ts',
    'tools/rc-confirm-rollout.ts',
    'tools/rc-deployment-forgejo.ts',
    'tools/rc-merge-check.ts',
    'tools/rc-open-proposal.ts',
    'tools/rc-rollout-ticket.ts',
  ]);
});

test('forge API paths are built only in src/forge/, except the known check of an operator rollout URL', () => {
  // A path names the API of one git server. Building it outside src/forge/ bypasses the Forge boundary and its dry run (AGENTS.md).
  // operator-rollout.ts compares a URL's path to the release API and sends nothing; it stays listed until that check moves to the forge.
  const apiPath = /\/api\/v1|\/api\/v4|api\.github\.com/;
  assert.deepEqual(
    files.filter((file) => !file.startsWith('src/forge/') && apiPath.test(text.get(file) ?? '')).sort(),
    ['src/release/operator-rollout.ts'],
  );
});
