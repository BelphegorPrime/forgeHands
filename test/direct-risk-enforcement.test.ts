// @ts-nocheck -- the merge fixtures are deliberately loose, like direct-two-keys and direct-security-review
// The risk assessment hands the merge decision the transient, verified diff paths beside the record it already returns.
// The paths are never serialised into the record or the ledger, and an unknown diff carries none at all.
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePullRisk, evaluatePullRiskDetailed } from '../src/agent/risk-assessment.ts';
import { riskEvidenceLine } from '../src/agent/risk-review-line.ts';
import type { RiskChange, RiskDiff, RiskPolicy } from '../src/agent/risk-rules.ts';
import type { Forge, PullRequest } from '../src/types/forge.ts';
import {
  API,
  approvedEvent,
  commentsOf,
  goodRoutes,
  mergerFor,
  securityComment,
  twoKeyRoutes,
  VERDICT_OK,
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
