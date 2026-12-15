// @ts-nocheck -- the merge fixtures are deliberately loose, like direct-two-keys and direct-security-review
// The risk assessment hands the merge decision the transient, verified diff paths beside the record it already returns.
// The paths are never serialised into the record or the ledger, and an unknown diff carries none at all.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { evaluatePullRisk, evaluatePullRiskDetailed } from '../src/agent/risk-assessment.ts';
import { riskEvidenceLine } from '../src/agent/risk-review-line.ts';
import type { RiskChange, RiskDiff, RiskPolicy } from '../src/agent/risk-rules.ts';
import { JobStore } from '../src/store/jobs.ts';
import type { Forge, PullRequest } from '../src/types/forge.ts';
import { prKey } from '../src/utils/keys.ts';
import {
  API,
  approvedEvent,
  commentsOf,
  ctx,
  goodRoutes,
  mergerFor,
  repo,
  REVIEWER,
  reviewsRoute,
  securityComment,
  twoKeyRoutes,
  VERDICT_OK,
  WORKER,
} from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const MERGE_BASE = 'b'.repeat(40);

const pull = (): PullRequest => ({
  number: 42,
  title: 'Fix it',
  state: 'open',
  merged: false,
  updated_at: '2026-12-14T00:00:00Z',
  head: { ref: 'ai/issue-1384', sha: HEAD },
});

const policy: RiskPolicy = { mode: 'advisory', revision: 'rev-1', rules: [] };

const complete = (changes: RiskChange[]): RiskDiff => ({
  status: 'complete',
  head: HEAD,
  mergeBase: MERGE_BASE,
  changes,
});

const forgeFor = (riskDiff: NonNullable<Forge['riskDiff']>): Forge =>
  ({
    kind: 'forgejo',
    riskDiff,
    riskCommitStatus: async (_repository: string, sha: string) => ({ sha, total_count: 0, statuses: [] }),
  }) as unknown as Forge;

test('a complete diff returns both sides of a rename, sorted and de-duplicated', async () => {
  const forge = forgeFor(() =>
    Promise.resolve(
      complete([
        { path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' },
        { path: 'z.ts', kind: 'modified' },
        { path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' },
      ]),
    ),
  );

  const { record, paths } = await evaluatePullRiskDetailed(forge, 'Owner/Repo', pull(), policy, 123);

  assert.deepEqual(paths, ['a.ts', 'b.ts', 'z.ts']);
  assert.equal(record.repository, 'owner/repo');
  assert.equal(record.mergeBase, MERGE_BASE);
  assert.equal(record.severity, 'low');
});

test('an unknown diff returns no paths and records diff_unknown', async () => {
  const forge = forgeFor(() => Promise.resolve({ status: 'unknown', reason: 'read failed' }));

  const { record, paths } = await evaluatePullRiskDetailed(forge, 'owner/repo', pull(), policy, 123);

  assert.equal(paths, null);
  assert.deepEqual(record.missingEvidence, ['diff_unknown']);
});

test('a malformed complete diff returns no paths and records diff_unknown', async () => {
  const forge = forgeFor(() =>
    Promise.resolve({
      status: 'complete',
      head: HEAD,
      mergeBase: 'not-a-sha',
      changes: [{ path: 'b.ts', kind: 'renamed' }],
    } as unknown as RiskDiff),
  );

  const { record, paths } = await evaluatePullRiskDetailed(forge, 'owner/repo', pull(), policy, 123);

  assert.equal(paths, null);
  assert.equal(record.mergeBase, null);
  assert.deepEqual(record.missingEvidence, ['diff_unknown']);
});

test('diff paths never reach the serialised record', async () => {
  const secretPath = 'db/migrations/0007_secret.sql';
  const newPath = 'src/elsewhere.ts';
  const forge = forgeFor(() =>
    Promise.resolve(
      complete([
        { path: secretPath, kind: 'modified' },
        { path: newPath, previousPath: secretPath, kind: 'renamed' },
      ]),
    ),
  );

  const { record, paths } = await evaluatePullRiskDetailed(forge, 'owner/repo', pull(), policy, 123);

  assert.ok(paths?.includes(secretPath), 'the verified paths are handed over');
  assert.ok(paths?.includes(newPath));
  assert.ok(!JSON.stringify(record).includes(secretPath), 'no path is serialised into the record');
  assert.ok(!JSON.stringify(record).includes(newPath));
});

test('evaluatePullRisk returns exactly the record of the detailed evaluation', async () => {
  const forge = forgeFor(() =>
    Promise.resolve(complete([{ path: 'b.ts', previousPath: 'a.ts', kind: 'renamed' }])),
  );

  const detailed = await evaluatePullRiskDetailed(forge, 'owner/repo', pull(), policy, 777);
  const record = await evaluatePullRisk(forge, 'owner/repo', pull(), policy, 777);

  assert.deepEqual(record, detailed.record);
});

// ---- the merge decision classifies from the union of the changed files and the verified diff paths, enforced only
const ENFORCED_HEAD = 'd'.repeat(40);
const ENFORCED_BASE = 'e'.repeat(40);

// `mode` starts as advisory because the deployment refuses `enforced` at startup; the test flips the parsed entry,
// exactly as direct-security-review's buildRisk does.
async function riskMerge({
  files,
  changes = [],
  deny = [],
  twoKeys,
  mode = 'enforced',
  diff = 'complete',
  extra = {},
  comments = [],
}) {
  const all = [{ created_at: '2026-11-15T11:00:00Z', user: { login: 'openhands' }, body: VERDICT_OK }, ...comments];
  const routes = goodRoutes({
    ['GET ' + API + '/pulls/34/files']: files.map((filename) => ({ filename })),
    ['GET ' + API + '/issues/34/comments']: all,
    ['GET ' + API + '/issues/34/comments?limit=100']: all,
    ['GET ' + API + '/git/commits/' + ENFORCED_HEAD]: { created: '2026-11-15T10:00:00Z' },
    ['GET ' + API + '/commits/' + ENFORCED_HEAD + '/status']: { state: 'success', total_count: 2 },
  });
  const made = await mergerFor(routes, {
    MERGE_POLICY: JSON.stringify({
      'owner/hello': { deny, ...(twoKeys ? { two_keys: twoKeys } : {}), risk: { mode: 'advisory', rules: [] } },
    }),
    ...extra,
  });
  const policy = made.config.mergePolicy.get('owner/hello');
  policy.risk.mode = mode;
  made.merger.forge.getPull = async () => ({
    number: 34,
    state: 'open',
    merged: false,
    mergeable: true,
    title: 'Fix it',
    head: { ref: 'ai/issue-26', sha: ENFORCED_HEAD },
    merge_base: ENFORCED_BASE,
    labels: [{ name: 'ai:approved' }],
  });
  made.merger.forge.riskDiff = async (_repository, _number, head) =>
    diff === 'complete'
      ? { status: 'complete', head, mergeBase: ENFORCED_BASE, changes }
      : { status: 'unknown', reason: 'read failed' };
  return { ...made, policy };
}

test('enforced risk mode counts a protected old path of a rename, while advisory keeps the legacy changed list', async () => {
  const rename = {
    files: ['src/new.ts'],
    changes: [{ path: 'src/new.ts', previousPath: 'compose.yaml', kind: 'renamed' }],
    deny: ['compose.yaml'],
  };
  const advisory = await riskMerge({ ...rename, mode: 'advisory' });
  assert.equal(await advisory.merger.handle(approvedEvent()), 'merged');
  assert.ok(advisory.forgejo.wrote().includes('POST /pulls/34/merge'));

  const enforced = await riskMerge(rename);
  assert.equal(await enforced.merger.handle(approvedEvent()), 'protected_paths');
  assert.ok(!enforced.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(enforced.forgejo).at(-1), /`compose\.yaml`/);
});

test('enforced risk mode still takes the two-key path when every classified file is two_keys and the security review says OK', async () => {
  const twoKey = 'dddddddd';
  const { merger, forgejo } = await riskMerge({
    files: ['seed/infra/tests/a.test.ts'],
    changes: [{ path: 'seed/infra/tests/a.test.ts', previousPath: 'seed/infra/README.md', kind: 'renamed' }],
    deny: ['seed/infra/**'],
    twoKeys: ['seed/infra/tests/**', 'seed/infra/README.md'],
    extra: {
      LABEL_ROUTES: twoKeyRoutes(),
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN',
      SECURITY_TOKEN: 'security-token-value',
      SECURITY_REVIEWERS: 'security-bot',
      HUMAN_LOGIN: 'marcel',
    },
    comments: [securityComment('OK', twoKey)],
  });

  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(
    commentsOf(forgejo).at(-1),
    /merged: approved by the reviewer and the security review, CI green; the protected paths it touches are configured for two keys\./,
  );
});

test('enforced risk mode never relaxes the legacy protected-path refusal when the diff is unknown', async () => {
  const same = { files: ['compose.yaml'], changes: [], deny: ['compose.yaml'], diff: 'unknown' };
  const advisory = await riskMerge({ ...same, mode: 'advisory' });
  assert.equal(await advisory.merger.handle(approvedEvent()), 'protected_paths');
  const enforced = await riskMerge(same);
  assert.equal(await enforced.merger.handle(approvedEvent()), 'protected_paths');
  assert.ok(!enforced.forgejo.wrote().includes('POST /pulls/34/merge'));
});

// ---- the additive risk gates: enforced only, evaluated after the legacy guards and before the two-key limit and hold
const GATE_HEAD = 'f'.repeat(40);
const GATE_BASE = '2'.repeat(40);
const DB_FILE = 'db/migrations/001.sql';

// The rules go through the real MERGE_POLICY decoder; `mode` is flipped on the parsed entry, as the deployment refuses `enforced`.
async function gateMerge({
  rule = { id: 'gate', severity: 'elevated', paths: ['db/**'] },
  files = [DB_FILE],
  changes = [{ path: DB_FILE, kind: 'modified' }],
  diff = 'complete',
  mode = 'enforced',
  deny = [],
  twoKeys,
  statuses = [],
  publishers = ['ci-bot'],
  comments,
  extra = {},
  routes = {},
} = {}) {
  const all =
    comments ?? [{ created_at: '2026-11-15T11:00:00Z', user: { login: 'openhands' }, body: VERDICT_OK }];
  const made = await mergerFor(
    goodRoutes({
      ['GET ' + API + '/pulls/34/files']: files.map((filename) => ({ filename })),
      ['GET ' + API + '/issues/34/comments']: all,
      ['GET ' + API + '/git/commits/' + GATE_HEAD]: { created: '2026-11-15T10:00:00Z' },
      ['GET ' + API + '/commits/' + GATE_HEAD + '/status']: { state: 'success', total_count: 2 },
      ...routes,
    }),
    {
      MERGE_POLICY: JSON.stringify({
        'owner/hello': {
          deny,
          ...(twoKeys ? { two_keys: twoKeys } : {}),
          risk: { mode: 'advisory', trusted_check_publishers: publishers, rules: [rule] },
        },
      }),
      SECURITY_REVIEWERS: 'security-bot',
      HUMAN_LOGIN: 'marcel',
      ...extra,
    },
  );
  const policy = made.config.mergePolicy.get('owner/hello');
  policy.risk.mode = mode;
  made.merger.forge.getPull = async () => ({
    number: 34,
    state: 'open',
    merged: false,
    mergeable: true,
    title: 'Fix it',
    head: { ref: 'ai/issue-26', sha: GATE_HEAD },
    merge_base: GATE_BASE,
    labels: [{ name: 'ai:approved' }],
  });
  made.merger.forge.riskDiff = async (_repository, _number, head) =>
    diff === 'complete'
      ? { status: 'complete', head, mergeBase: GATE_BASE, changes }
      : { status: 'unknown', reason: 'read failed' };
  made.merger.forge.riskCommitStatus = async (_repository, sha) => ({
    sha,
    total_count: statuses.length,
    statuses,
  });
  return { ...made, policy, all };
}

// The verdict of an allowlisted reviewer for the exact tuple of the record, in the canonical evidence line.
const riskReview = (policy, verdict, { head = GATE_HEAD, base = GATE_BASE, login = 'security-bot' } = {}) => ({
  created_at: '2026-11-15T11:05:00Z',
  user: { login },
  body:
    '## Security review: ' +
    verdict +
    '\n' +
    riskEvidenceLine({ head, mergeBase: base, policyRevision: policy.risk.revision }) +
    '\n' +
    'evidence '.repeat(40),
});

const checkRun = (context, status, login = 'ci-bot') => ({ context, status, creator: { login } });

test('risk gates: a named check that has not reported success refuses with risk_checks_missing, and the aggregate green is no substitute', async () => {
  const rule = { id: 'build', severity: 'low', paths: ['db/**'], required_checks: ['risk-check'] };
  const pending = await gateMerge({ rule, statuses: [checkRun('risk-check', 'pending')] });
  assert.equal(await pending.merger.handle(approvedEvent()), 'risk_checks_missing');
  assert.ok(!pending.forgejo.wrote().includes('POST /pulls/34/merge'));

  const untrusted = await gateMerge({ rule, statuses: [checkRun('risk-check', 'success', 'openhands')] });
  assert.equal(await untrusted.merger.handle(approvedEvent()), 'risk_checks_missing', 'the worker is no publisher');
  assert.ok(!untrusted.forgejo.wrote().includes('POST /pulls/34/merge'));

  const missing = await gateMerge({ rule, statuses: [] });
  assert.equal(await missing.merger.handle(approvedEvent()), 'risk_checks_missing');
  assert.ok(!missing.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: the trusted named check reporting success merges', async () => {
  const { merger, forgejo } = await gateMerge({
    rule: { id: 'build', severity: 'low', paths: ['db/**'], required_checks: ['risk-check'] },
    statuses: [checkRun('risk-check', 'success')],
  });
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(forgejo).at(-1), /merged: approved by the reviewer, CI green, no protected path touched\./);
});

test('risk gates: a missing migration proof hands over to a human', async () => {
  const { merger, forgejo } = await gateMerge({
    rule: { id: 'migration', severity: 'low', paths: ['db/**'], migration_proof_checks: ['migration-proof'] },
    statuses: [checkRun('migration-proof', 'failure')],
  });
  assert.equal(await merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(forgejo).at(-1), /migration_proof_missing:migration-proof/);
  assert.match(commentsOf(forgejo).at(-1), /@marcel/, 'the hand-over mentions the human');
});

test('risk gates: an unknown severity and an unknown diff hand over', async () => {
  const { merger, forgejo } = await gateMerge({ diff: 'unknown' });
  assert.equal(await merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(forgejo).at(-1), /diff_unknown/);
});

test('risk gates: gates.human hands over even when everything else would merge', async () => {
  const { merger, forgejo } = await gateMerge({ rule: { id: 'human', severity: 'low', paths: ['db/**'], human: true } });
  assert.equal(await merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(forgejo).at(-1), /keeps these changes for a person/);
});

test('risk gates: an exact OK security review satisfies the gate and merges through the two-key hold path', async () => {
  const made = await gateMerge({
    rule: { id: 'security', severity: 'elevated', paths: ['db/**'] },
  });
  made.all.push(riskReview(made.policy, 'OK'));
  assert.equal(await made.merger.handle(approvedEvent()), 'merged');
  assert.ok(made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(
    commentsOf(made.forgejo).at(-1),
    /merged: approved by the reviewer and the security review the risk policy requires, CI green\./,
  );
});

test('risk gates: an advisory policy with the same rules merges exactly as before', async () => {
  const { merger, forgejo } = await gateMerge({
    rule: { id: 'human', severity: 'high', paths: ['db/**'], security_review: true },
    mode: 'advisory',
  });
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: a pending security review waits, and a missing one hands over', async () => {
  const waiting = await gateMerge({ rule: { id: 'security', severity: 'elevated', paths: ['db/**'] } });
  waiting.merger.securityPending = () => true;
  assert.equal(await waiting.merger.handle(approvedEvent()), 'awaiting_security_review');
  assert.ok(!waiting.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.equal(commentsOf(waiting.forgejo).length, 0, 'waiting writes no hand-over');

  waiting.merger.securityPending = () => false;
  assert.equal(await waiting.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!waiting.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(waiting.forgejo).at(-1), /security_review_missing/);
});

test('risk gates: CONCERNS hands over and never merges', async () => {
  const made = await gateMerge({ rule: { id: 'security', severity: 'elevated', paths: ['db/**'] } });
  made.all.push(riskReview(made.policy, 'CONCERNS'));
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /has CONCERNS/);
});

test('risk gates: a review for another head, merge base or policy revision is stale and hands over', async () => {
  for (const over of [{ head: 'e'.repeat(40) }, { base: '3'.repeat(40) }, { revision: 'a'.repeat(64) }]) {
    const made = await gateMerge({ rule: { id: 'security', severity: 'elevated', paths: ['db/**'] } });
    const review = riskReview(made.policy, 'OK', over);
    if (over.revision) review.body = review.body.replace(made.policy.risk.revision, over.revision);
    made.all.push(review);
    assert.equal(await made.merger.handle(approvedEvent()), 'risk_human', JSON.stringify(over));
    assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
    assert.match(commentsOf(made.forgejo).at(-1), /security_review_stale/);
  }
});

test('risk gates: a verdict from a login outside SECURITY_REVIEWERS never satisfies the gate', async () => {
  const made = await gateMerge({ rule: { id: 'security', severity: 'elevated', paths: ['db/**'] } });
  made.all.push(riskReview(made.policy, 'OK', { login: 'openhands' }));
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /security_review_missing/);
});

test('risk gates: an unreadable review is never OK', async () => {
  // The first read is the legacy verdict, which must still approve the commit; the second is the risk review at the gate.
  let reads = 0;
  const reviewComment = [
    { created_at: '2026-11-15T11:00:00Z', user: { login: 'openhands' }, body: VERDICT_OK },
  ];
  const { merger, forgejo } = await gateMerge({
    rule: { id: 'security', severity: 'elevated', paths: ['db/**'] },
    routes: {
      ['GET ' + API + '/issues/34/comments']: () => (++reads === 1 ? reviewComment : { __status: 500 }),
    },
  });
  assert.equal(await merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(forgejo).at(-1), /security_review_missing/);
});

test('risk gates: a repeated handle posts the hand-over remark once', async () => {
  const { merger, forgejo } = await gateMerge({
    rule: { id: 'human', severity: 'low', paths: ['db/**'], human: true },
  });
  assert.equal(await merger.handle(approvedEvent()), 'risk_human');
  assert.equal(await merger.handle(approvedEvent()), 'risk_human');
  assert.equal(commentsOf(forgejo).length, 1, 'the second sweep writes no second comment');
});

test('risk gates: the protected-path gate and the risk review are a union, both must hold', async () => {
  const rule = { id: 'security', severity: 'elevated', paths: ['db/**'] };
  const twoKey = { deny: ['db/**'], twoKeys: ['db/**'], rule };
  const extra = {
    LABEL_ROUTES: twoKeyRoutes(),
    AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN',
    SECURITY_TOKEN: 'security-token-value',
  };

  // The legacy second key says OK, but the policy's own review is missing: the human is called.
  const legacyOnly = await gateMerge({ ...twoKey, extra });
  legacyOnly.all.push(securityComment('OK', GATE_HEAD.slice(0, 8)));
  assert.equal(await legacyOnly.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!legacyOnly.forgejo.wrote().includes('POST /pulls/34/merge'));

  // The risk review says OK, but the protected-path gate has no second key: the legacy result stays.
  const riskOnly = await gateMerge(twoKey);
  riskOnly.all.push(riskReview(riskOnly.policy, 'OK'));
  assert.equal(await riskOnly.merger.handle(approvedEvent()), 'protected_paths');
  assert.ok(!riskOnly.forgejo.wrote().includes('POST /pulls/34/merge'));

  // Both keys hold: it merges.
  const both = await gateMerge({ ...twoKey, extra });
  both.all.push(securityComment('OK', GATE_HEAD.slice(0, 8)), riskReview(both.policy, 'OK'));
  assert.equal(await both.merger.handle(approvedEvent()), 'merged');
  assert.ok(both.forgejo.wrote().includes('POST /pulls/34/merge'));
});

const RISK_RULE = { id: 'security', severity: 'elevated', paths: ['db/**'] };
const HOLD_ENV = { TWO_KEYS_HOLD_MINUTES: '30' };
const MINUTE = 60000;

// A ledger in the test directory, loaded as the dispatcher gives it to the merger.
async function holdLedger(name) {
  const store = new JobStore(join(ctx.dir, name));
  await store.load();
  return store;
}

test('risk gates: a head or merge base that moves during the merge refuses with risk_stale and merges nothing', async () => {
  for (const moved of [{ head: { ref: 'ai/issue-26', sha: 'e'.repeat(40) } }, { merge_base: '3'.repeat(40) }]) {
    const made = await gateMerge({ rule: RISK_RULE });
    made.all.push(riskReview(made.policy, 'OK'));
    // The first read is the decision's own; every read after it is the recheck just before the merge.
    const read = made.merger.forge.getPull;
    let reads = 0;
    made.merger.forge.getPull = async (...args) => {
      const pull = await read(...args);
      return ++reads < 2 ? pull : { ...pull, ...moved };
    };
    assert.equal(await made.merger.handle(approvedEvent()), 'risk_stale', JSON.stringify(moved));
    assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'), JSON.stringify(moved));
  }
});

test('risk hold: a risk-added hold is tied to its merge base and policy revision, and a restart on the same head resumes it unchanged', async () => {
  let clock = ctx.clock;
  const first = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV });
  first.all.push(riskReview(first.policy, 'OK'));
  first.merger.ledger = await holdLedger('risk-hold.json');
  first.merger.now = () => clock;
  assert.equal(await first.merger.handle(approvedEvent()), 'held');
  const started = first.merger.ledger.holds.get(prKey(repo, 34));
  assert.equal(started.merge_after, clock + 30 * MINUTE);
  assert.equal(started.risk_merge_base, GATE_BASE);
  assert.equal(started.risk_policy_revision, first.policy.risk.revision);

  // A restart with the same head, base and revision: the same hold, neither extended nor shortened.
  clock += 10 * MINUTE;
  const restarted = await holdLedger('risk-hold.json');
  const second = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV, comments: first.all });
  second.merger.ledger = restarted;
  second.merger.now = () => clock;
  assert.equal(await second.merger.handle(approvedEvent()), 'held');
  assert.equal(restarted.holds.get(prKey(repo, 34)).merge_after, started.merge_after);

  // The old hold has run out by now. A changed policy revision starts a full hold period again instead of merging.
  clock = started.merge_after + MINUTE;
  const changed = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV, comments: first.all });
  const REVISION_2 = 'c'.repeat(64);
  changed.policy.risk.revision = REVISION_2;
  changed.all.push(riskReview(changed.policy, 'OK'));
  changed.merger.ledger = restarted;
  changed.merger.now = () => clock;
  assert.equal(await changed.merger.handle(approvedEvent()), 'held');
  assert.ok(!changed.forgejo.wrote().includes('POST /pulls/34/merge'));
  const restartedHold = restarted.holds.get(prKey(repo, 34));
  assert.equal(restartedHold.merge_after, clock + 30 * MINUTE);
  assert.equal(restartedHold.risk_policy_revision, REVISION_2);
});

test('risk hold: HOLD_LABEL stops a risk-added hold, and the hold keeps its risk fields', async () => {
  const made = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV });
  made.all.push(riskReview(made.policy, 'OK'));
  made.merger.ledger = await holdLedger('risk-hold-label.json');
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({
    ...(await read(...args)),
    labels: [{ name: 'ai:approved' }, { name: 'ai:hold' }],
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'held_label');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  const hold = made.merger.ledger.holds.get(prKey(repo, 34));
  assert.equal(hold.merge_after, null);
  assert.equal(hold.risk_merge_base, GATE_BASE);
});

test('risk hold: a legacy two-key hold keeps no risk fields, as before', async () => {
  const rule = RISK_RULE;
  const made = await gateMerge({
    deny: ['db/**'],
    twoKeys: ['db/**'],
    rule,
    extra: {
      LABEL_ROUTES: twoKeyRoutes(),
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN',
      SECURITY_TOKEN: 'security-token-value',
      ...HOLD_ENV,
    },
  });
  made.all.push(securityComment('OK', GATE_HEAD.slice(0, 8)), riskReview(made.policy, 'OK'));
  made.merger.ledger = await holdLedger('legacy-hold.json');
  assert.equal(await made.merger.handle(approvedEvent()), 'held');
  const hold = made.merger.ledger.holds.get(prKey(repo, 34));
  assert.ok(hold, 'the two-key hold is kept');
  assert.equal(Object.hasOwn(hold, 'risk_merge_base'), false);
  assert.equal(Object.hasOwn(hold, 'risk_policy_revision'), false);
});

// ---- every legacy merge guard keeps its refusal when every enforced gate is green. A risk gate only adds a requirement.
const MATRIX_RULE = {
  id: 'gate',
  severity: 'elevated',
  paths: ['db/**'],
  required_checks: ['risk-check'],
  security_review: true,
};
const TWO_KEY_ENV = {
  LABEL_ROUTES: twoKeyRoutes(),
  AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN',
  SECURITY_TOKEN: 'security-token-value',
};
const HOLD_MINUTES_ENV = { ...TWO_KEY_ENV, TWO_KEYS_HOLD_MINUTES: '30' };

// Every gate the rule adds is green: the named check reports success from a trusted publisher and the security reviewer says OK for this tuple.
// `pull` overrides the pull request as Forgejo reports it, `ledger` seeds the store the holds and the daily limit read.
async function guarded({
  mode,
  pull = {},
  routes = {},
  extra = {},
  deny = [],
  twoKeys,
  legacyTwoKeys = false,
  ledger = null,
  statuses = [checkRun('risk-check', 'success')],
}) {
  const made = await gateMerge({
    rule: MATRIX_RULE,
    statuses,
    mode,
    deny,
    twoKeys,
    extra,
    routes,
  });
  made.all.push(riskReview(made.policy, 'OK'));
  if (legacyTwoKeys) made.all.push(securityComment('OK', GATE_HEAD.slice(0, 8)));
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({ ...(await read(...args)), ...pull });
  if (ledger) {
    made.merger.ledger = await holdLedger(ledger.name);
    for (const entry of ledger.merges ?? [])
      made.merger.ledger.merges.push({
        repository: repo,
        number: 1,
        branch: 'ai/issue-1',
        sha: null,
        two_keys: true,
        ...entry,
      });
  }
  return made;
}

const DAILY_LIMIT_ENV = { TWO_KEYS_DAILY_LIMIT: '1' };
const earlierMerge = (name) => ({ name, merges: [{ merged_at: Date.now() - 60000 }] });
const unauthorizedLabel = (name) => [{ name: 'ai:approved' }, { name }];

// Each row: a legacy guard, the refusal it gives without any risk policy, and the setup that trips it. The enforced run must match the advisory one.
const LEGACY_GUARDS = [
  { guard: 'no approval label in comment mode', refusal: 'not_approved', opts: { pull: { labels: [] } } },
  {
    guard: 'no native approval in review mode',
    refusal: 'no_valid_review',
    opts: {
      extra: {
        VERDICT_SOURCE: 'review',
        AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,REVIEWER_TOKEN',
        REVIEWER_TOKEN: 'tok-reviewer-one',
        LABEL_ROUTES: JSON.stringify({
          'ai:ready': { profile: WORKER, tier: 'free' },
          'ci:success': { profile: REVIEWER, tier: 'strong', on: 'ci_success', forgejo_token_secret: 'REVIEWER_TOKEN' },
        }),
      },
      routes: { ['GET ' + API + '/pulls/34/reviews']: [] },
    },
  },
  {
    guard: 'ineligible bot or a branch that is not an agent branch',
    refusal: 'not_an_agent_branch',
    opts: { pull: { head: { ref: 'feature/x', sha: GATE_HEAD } } },
  },
  {
    guard: 'red CI on the head',
    refusal: 'ci_not_green',
    opts: { routes: { ['GET ' + API + '/commits/' + GATE_HEAD + '/status']: { state: 'failure', total_count: 2 } } },
  },
  {
    guard: 'WIP title that Forgejo still reports as not mergeable',
    refusal: 'not_mergeable',
    opts: { pull: { title: 'WIP: Fix it', mergeable: false } },
  },
  { guard: 'mergeable false on a clean title', refusal: 'not_mergeable', opts: { pull: { mergeable: false } } },
  { guard: 'protected path outside two_keys', refusal: 'protected_paths', opts: { deny: ['db/**'] } },
  {
    guard: 'HOLD_LABEL on the pull request',
    refusal: 'held_label',
    opts: { pull: { labels: unauthorizedLabel('ai:hold') } },
  },
  {
    guard: 'BLOCKED_LABEL on the pull request',
    refusal: 'blocked',
    opts: { pull: { labels: unauthorizedLabel('ai:blocked') } },
  },
  {
    guard: 'two-key hold of a legacy protected path',
    refusal: 'held',
    opts: {
      deny: ['db/**'],
      twoKeys: ['db/**'],
      legacyTwoKeys: true,
      extra: HOLD_MINUTES_ENV,
      ledger: { name: 'matrix-hold.json' },
    },
  },
  {
    guard: 'daily limit of two-key merges',
    refusal: 'daily_limit',
    opts: {
      deny: ['db/**'],
      twoKeys: ['db/**'],
      legacyTwoKeys: true,
      extra: { ...TWO_KEY_ENV, ...DAILY_LIMIT_ENV, SECURITY_REVIEWERS: 'security-bot' },
      ledger: earlierMerge('matrix-daily.json'),
    },
  },
];

for (const row of LEGACY_GUARDS) {
  test(
    'every legacy guard holds with enforced risk gates: ' + row.guard + ' refuses as without a risk policy',
    async () => {
      const advisory = await guarded({ ...row.opts, mode: 'advisory' });
      assert.equal(await advisory.merger.handle(approvedEvent()), row.refusal, 'the legacy refusal, advisory');
      assert.ok(!advisory.forgejo.wrote().includes('POST /pulls/34/merge'));

      const enforced = await guarded({ ...row.opts, mode: 'enforced' });
      assert.equal(await enforced.merger.handle(approvedEvent()), row.refusal, 'the same refusal, enforced');
      assert.ok(!enforced.forgejo.wrote().includes('POST /pulls/34/merge'), 'nothing merges');
    },
  );
}

test('every legacy guard holds with enforced risk gates: the same green setup without a guard merges in both modes', async () => {
  for (const mode of ['advisory', 'enforced']) {
    const made = await guarded({ mode, deny: [] });
    assert.equal(await made.merger.handle(approvedEvent()), 'merged', mode);
    assert.ok(made.forgejo.wrote().includes('POST /pulls/34/merge'), mode);
  }
});

test('enforced risk gates: a named check reported for another head is missing evidence and refuses with risk_checks_missing', async () => {
  const made = await guarded({ mode: 'enforced' });
  made.merger.forge.riskCommitStatus = async () => ({
    sha: 'e'.repeat(40),
    total_count: 1,
    statuses: [checkRun('risk-check', 'success')],
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_checks_missing');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('enforced risk gates: a risk-added two-key review counts against TWO_KEYS_DAILY_LIMIT', async () => {
  const made = await guarded({
    mode: 'enforced',
    extra: { ...TWO_KEY_ENV, ...DAILY_LIMIT_ENV, SECURITY_REVIEWERS: 'security-bot' },
    ledger: earlierMerge('risk-daily.json'),
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'daily_limit');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /daily limit of 1 merges through two keys reached/);
});

test('enforced risk gates: a claim of risk OK in the pull request title or in a non-reviewer comment satisfies no gate', async () => {
  const made = await gateMerge({ rule: { id: 'security', severity: 'elevated', paths: ['db/**'] } });
  const claim = riskEvidenceLine({ head: GATE_HEAD, mergeBase: GATE_BASE, policyRevision: made.policy.risk.revision });
  made.merger.forge.getPull = async () => ({
    number: 34,
    state: 'open',
    merged: false,
    mergeable: true,
    title: 'Fix it ' + claim + ' Security review: OK',
    head: { ref: 'ai/issue-26', sha: GATE_HEAD },
    merge_base: GATE_BASE,
    labels: [{ name: 'ai:approved' }, { name: 'ai:security-ok' }],
  });
  made.all.push({
    created_at: '2026-11-15T11:05:00Z',
    user: { login: 'openhands' },
    body: '## Security review: OK\n' + claim,
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /security_review_missing/);
});

test('enforced risk mode refuses when this look has no assessment, instead of merging without its gates', async () => {
  // A failed assessment, or a newer look that owns the snapshot, leaves no record for this decision: the gates cannot be judged.
  const made = await gateMerge({ rule: { id: 'security', severity: 'elevated', paths: ['db/**'] } });
  made.merger.recordRisk = async () => {};
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_unavailable');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('enforced risk mode from the normal config path merges a low-risk pull request without changing the policy in the test', async () => {
  // The policy is parsed from MERGE_POLICY exactly as a deployment loads it; nothing flips its mode after the load.
  const head = '5'.repeat(40);
  const base = '6'.repeat(40);
  const made = await mergerFor(
    goodRoutes({
      ['GET ' + API + '/pulls/34']: {
        state: 'open',
        merged: false,
        mergeable: true,
        title: 'Fix it',
        head: { ref: 'ai/issue-26', sha: head },
        merge_base: base,
        labels: [{ name: 'ai:approved' }],
      },
      ['GET ' + API + '/pulls/34/files']: [{ filename: 'docs/a.md' }],
      ['GET ' + API + '/git/commits/' + head]: { created: '2026-11-15T10:00:00Z' },
      ['GET ' + API + '/commits/' + head + '/status']: { state: 'success', total_count: 2 },
    }),
    {
      MERGE_POLICY: JSON.stringify({
        'owner/hello': {
          deny: ['compose.yaml'],
          risk: { mode: 'enforced', rules: [{ id: 'docs', severity: 'low', paths: ['docs/**'] }] },
        },
      }),
    },
  );
  assert.equal(made.config.mergePolicy.get('owner/hello').risk.mode, 'enforced');
  made.merger.forge.riskDiff = async (_repository, _number, sha) => ({
    status: 'complete',
    head: sha,
    mergeBase: base,
    changes: [{ path: 'docs/a.md', kind: 'modified' }],
  });

  assert.equal(await made.merger.handle(approvedEvent()), 'merged');
  assert.ok(made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(
    commentsOf(made.forgejo).at(-1),
    /merged: approved by the reviewer, CI green, no protected path touched\./,
  );
});

test('risk gates: a named check for another head does not satisfy the exact-head requirement', async () => {
  const rule = { id: 'build', severity: 'low', paths: ['db/**'], required_checks: ['risk-check'] };
  const exact = await gateMerge({ rule, statuses: [checkRun('risk-check', 'success')] });
  assert.equal(await exact.merger.handle(approvedEvent()), 'merged');

  const other = await gateMerge({ rule, statuses: [checkRun('risk-check', 'success')] });
  other.merger.forge.riskCommitStatus = async () => ({
    sha: '1'.repeat(40),
    total_count: 1,
    statuses: [checkRun('risk-check', 'success')],
  });
  assert.equal(await other.merger.handle(approvedEvent()), 'risk_checks_missing');
  assert.ok(!other.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: a malformed complete diff is an unknown severity and hands over to a human', async () => {
  const made = await gateMerge({ rule: RISK_RULE });
  made.merger.forge.riskDiff = async (_repository, _number, head) => ({
    status: 'complete',
    head,
    mergeBase: 'not-a-sha',
    changes: [{ path: DB_FILE, kind: 'modified' }],
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  const text = commentsOf(made.forgejo).at(-1);
  assert.match(text, /the risk severity is unknown/);
  assert.match(text, /diff_unknown/);
});

test('risk gates: a policy, head or merge base change between attempts never reuses the earlier review or hold', async () => {
  for (const change of ['head', 'base', 'policy']) {
    const first = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV });
    first.all.push(riskReview(first.policy, 'OK'));
    first.merger.ledger = await holdLedger(`risk-change-${change}.json`);
    first.merger.now = () => ctx.clock;
    assert.equal(await first.merger.handle(approvedEvent()), 'held', change);

    const movedHead = '5'.repeat(40);
    const second = await gateMerge({
      rule: RISK_RULE,
      extra: HOLD_ENV,
      comments: first.all,
      routes: {
        ['GET ' + API + '/commits/' + movedHead + '/status']: { state: 'success', total_count: 2 },
        ['GET ' + API + '/git/commits/' + movedHead]: { created: '2026-11-15T10:00:00Z' },
      },
    });
    second.merger.ledger = first.merger.ledger;
    second.merger.now = () => ctx.clock + 5 * MINUTE;
    if (change === 'policy') second.policy.risk.revision = 'd'.repeat(64);
    if (change === 'head' || change === 'base') {
      const read = second.merger.forge.getPull;
      second.merger.forge.getPull = async (...args) => {
        const pull = await read(...args);
        return change === 'head'
          ? { ...pull, head: { ...pull.head, sha: movedHead } }
          : { ...pull, merge_base: '4'.repeat(40) };
      };
    }
    if (change === 'base') {
      second.merger.forge.riskDiff = async (_repository, _number, head) => ({
        status: 'complete',
        head,
        mergeBase: '4'.repeat(40),
        changes: [{ path: DB_FILE, kind: 'modified' }],
      });
    }
    assert.equal(await second.merger.handle(approvedEvent()), 'risk_human', change);
    assert.ok(!second.forgejo.wrote().includes('POST /pulls/34/merge'), change);
  }
});

test('risk gates: a same-head restart re-evaluates current evidence instead of reusing the saved risk record', async () => {
  const first = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV });
  first.merger.ledger = await holdLedger('risk-restart-evidence.json');
  first.merger.now = () => ctx.clock;
  assert.equal(await first.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(first.merger.ledger.riskRecords.size > 0, 'the earlier snapshot is saved only as explanatory data');

  const restarted = await holdLedger('risk-restart-evidence.json');
  const second = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV, comments: first.all });
  second.merger.ledger = restarted;
  second.merger.now = () => ctx.clock + MINUTE;
  second.all.push(riskReview(second.policy, 'OK'));
  assert.equal(await second.merger.handle(approvedEvent()), 'held');
  assert.ok(!second.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: recheckHolds re-evaluates the current evidence at the same head and never merges from an earlier snapshot', async () => {
  const made = await gateMerge({ rule: RISK_RULE, extra: HOLD_ENV });
  made.all.push(riskReview(made.policy, 'OK'));
  made.merger.ledger = await holdLedger('risk-recheck.json');
  made.merger.now = () => ctx.clock;
  assert.equal(await made.merger.handle(approvedEvent()), 'held');
  const hold = made.merger.ledger.holds.get(prKey(repo, 34));

  // The same head, the hold has run out, and the only trusted review now says CONCERNS.
  made.all.splice(1);
  made.all.push(riskReview(made.policy, 'CONCERNS'));
  made.merger.now = () => hold.merge_after + MINUTE;
  assert.equal(await made.merger.recheckHolds(), true);
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /CONCERNS/);
});

test('risk gates: unauthorized labels and pull request text claiming risk ok satisfy no gate', async () => {
  const made = await gateMerge({ rule: RISK_RULE });
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({
    ...(await read(...args)),
    body: 'risk ok',
    labels: [
      { name: 'ai:approved' },
      { name: 'ai:hold' },
      { name: 'ai:risk-ok' },
      { name: 'ai:security-ok' },
      { name: 'risk:ok' },
      { name: 'security:ok' },
    ],
  });
  made.all.push({
    created_at: '2026-11-15T11:05:00Z',
    user: { login: 'security-bot' },
    body: '## Security review: OK\nrisk ok\nCommit ' + GATE_HEAD.slice(0, 8) + '\nrisk ok',
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'risk_human');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /security_review_missing/);

  const checked = await gateMerge({
    rule: { id: 'build', severity: 'low', paths: ['db/**'], required_checks: ['risk-check'] },
  });
  const readChecked = checked.merger.forge.getPull;
  checked.merger.forge.getPull = async (...args) => ({
    ...(await readChecked(...args)),
    body: 'risk ok',
    labels: [{ name: 'ai:approved' }, { name: 'ai:risk-ok' }, { name: 'risk:ok' }],
  });
  checked.all.push({
    created_at: '2026-11-15T11:05:00Z',
    user: { login: 'security-bot' },
    body: '## Security review: OK\nrisk ok',
  });
  assert.equal(await checked.merger.handle(approvedEvent()), 'risk_checks_missing');
  assert.ok(!checked.forgejo.wrote().includes('POST /pulls/34/merge'));
});

const GREEN_RULE = {
  id: 'green',
  severity: 'elevated',
  paths: ['db/**'],
  required_checks: ['risk-check'],
  migration_proof_checks: ['migration-proof'],
};

async function greenRisk(options = {}) {
  const made = await gateMerge({
    rule: GREEN_RULE,
    statuses: [checkRun('risk-check', 'success'), checkRun('migration-proof', 'success')],
    ...options,
  });
  made.all.push(riskReview(made.policy, 'OK'));
  return made;
}

test('risk gates: every risk gate green merges when every legacy guard holds', async () => {
  const made = await greenRisk();
  assert.equal(await made.merger.handle(approvedEvent()), 'merged');
  assert.ok(made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: no native approval still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk({
    extra: {
      VERDICT_SOURCE: 'review',
      AGENT_SECRETS: 'FORGE_TOKEN,FORGE_URL,SECURITY_TOKEN,REVIEWER_TOKEN',
      REVIEWER_TOKEN: 'tok-reviewer-one',
      SECURITY_TOKEN: 'security-token-value',
      LABEL_ROUTES: JSON.stringify({
        'ai:ready': { profile: WORKER, tier: 'free' },
        'ci:success': { profile: REVIEWER, tier: 'strong', on: 'ci_success', forgejo_token_secret: 'REVIEWER_TOKEN' },
      }),
    },
    routes: reviewsRoute([]),
  });
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({ ...(await read(...args)), labels: [] });
  assert.equal(await made.merger.handle(approvedEvent()), 'not_approved');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: an ineligible bot pull request still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk({
    extra: { BOT_AUTHORS: 'renovate', BOT_BRANCH_PREFIXES: 'renovate/' },
  });
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({
    ...(await read(...args)),
    user: { login: 'renovate' },
    head: { ref: 'feature/not-allowed', sha: GATE_HEAD },
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'not_an_agent_branch');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: red CI still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk({
    routes: {
      ['GET ' + API + '/commits/' + GATE_HEAD + '/status']: { state: 'failure', total_count: 1 },
    },
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'ci_not_green');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: a WIP title is cleaned and a still blocked pull request refuses in enforced mode with every risk gate green', async () => {
  let cleaned = false;
  const made = await greenRisk({
    routes: {
      ['PATCH ' + API + '/pulls/34']: () => {
        cleaned = true;
        return {};
      },
    },
  });
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => {
    const pull = await read(...args);
    return {
      ...pull,
      title: cleaned ? 'Fix it' : 'WIP: Fix it',
      mergeable: cleaned ? false : true,
    };
  };
  assert.equal(await made.merger.handle(approvedEvent()), 'not_mergeable');
  assert.equal(cleaned, true, 'the WIP marker is still removed first');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: a protected path outside two_keys still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk({
    deny: [DB_FILE, 'compose.yaml'],
    twoKeys: ['compose.yaml'],
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'protected_paths');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: a pull request that is not mergeable still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk();
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({ ...(await read(...args)), mergeable: false });
  assert.equal(await made.merger.handle(approvedEvent()), 'not_mergeable');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: the hold label still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk();
  const read = made.merger.forge.getPull;
  made.merger.forge.getPull = async (...args) => ({
    ...(await read(...args)),
    labels: [{ name: 'ai:approved' }, { name: 'ai:hold' }],
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'held_label');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('risk gates: the two-key hold still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk({ extra: HOLD_ENV });
  made.merger.ledger = await holdLedger('green-hold.json');
  made.merger.now = () => ctx.clock;
  assert.equal(await made.merger.handle(approvedEvent()), 'held');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  const hold = made.merger.ledger.holds.get(prKey(repo, 34));
  assert.equal(hold.merge_after, ctx.clock + 30 * MINUTE);
});

test('risk gates: the daily limit still refuses in enforced mode with every risk gate green', async () => {
  const made = await greenRisk({ extra: { TWO_KEYS_DAILY_LIMIT: '1' } });
  made.merger.ledger = await holdLedger('green-daily-limit.json');
  made.merger.now = () => ctx.clock;
  made.merger.ledger.merges.push({
    repository: repo.toLowerCase(),
    number: 33,
    branch: 'ai/issue-33',
    sha: null,
    merged_at: ctx.clock - MINUTE,
    two_keys: true,
  });
  assert.equal(await made.merger.handle(approvedEvent()), 'daily_limit');
  assert.ok(!made.forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.match(commentsOf(made.forgejo).at(-1), /daily limit of 1 merges through two keys reached/);
});
