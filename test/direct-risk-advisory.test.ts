// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// Advisory risk at the merge decision boundary: a snapshot is recorded and logged, never allowed to change the outcome.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/store/jobs.ts';
import { prKey } from '../src/utils/keys.ts';
import { API, approvedEvent, ctx, goodRoutes, mergerFor, repo } from './helpers/direct.ts';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'd'.repeat(40);
const MERGE_BASE = 'b'.repeat(40);

const policy = (revisionRule = 'migrations') => ({
  'owner/hello': {
    deny: ['compose.yaml', '.github/**', 'docs/**/*.secret'],
    risk: {
      mode: 'advisory',
      rules: [
        {
          id: revisionRule,
          severity: 'high',
          paths: ['db/migrations/**'],
          required_checks: ['ci/schema'],
          migration_proof_checks: ['ci/migrate'],
        },
      ],
      trusted_check_publishers: ['ci-bot'],
    },
  },
});

const routesFor = (head = HEAD, { ci = true } = {}) =>
  goodRoutes({
    ['GET ' + API + '/pulls/34']: {
      number: 34,
      state: 'open',
      merged: false,
      mergeable: true,
      title: 'Fix it',
      head: { ref: 'ai/issue-26', sha: head },
      labels: [{ name: 'ai:approved' }],
    },
    ['GET ' + API + '/commits/' + head + '/status']: ci
      ? { state: 'success', total_count: 2 }
      : { state: 'failure', total_count: 1 },
    ['GET ' + API + '/git/commits/' + head]: { created: '2026-11-15T10:00:00Z' },
  });

const completeDiff = (head) => ({
  status: 'complete',
  head,
  mergeBase: MERGE_BASE,
  changes: [{ path: 'db/migrations/001.sql', kind: 'modified' }],
});

async function ledger(name = 'ledger.json') {
  const store = new JobStore(join(ctx.dir, name));
  await store.load();
  return store;
}

function capture(merger) {
  const lines = [];
  merger.logger = { error: (...args) => lines.push(args.join(' ')) };
  return lines;
}

test('advisory high risk with missing evidence merges exactly like a policy without risk', async () => {
  const plain = await mergerFor(routesFor());
  const plainOutcome = await plain.merger.handle(approvedEvent());

  const risked = await mergerFor(routesFor(), { MERGE_POLICY: JSON.stringify(policy()) });
  const store = await ledger();
  risked.merger.ledger = store;
  const lines = capture(risked.merger);
  risked.merger.forge.riskDiff = async (_repository, _number, head) => completeDiff(head);
  risked.merger.forge.riskCommitStatus = async (_repository, sha) => ({ sha, total_count: 0, statuses: [] });
  const riskedOutcome = await risked.merger.handle(approvedEvent());

  assert.equal(plainOutcome, 'merged');
  assert.equal(riskedOutcome, plainOutcome);
  assert.deepEqual(risked.forgejo.wrote(), plain.forgejo.wrote());

  const record = store.riskRecords.get(prKey(repo, 34));
  assert.equal(record.head, HEAD);
  assert.equal(record.mergeBase, MERGE_BASE);
  assert.equal(record.mode, 'advisory');
  assert.equal(record.severity, 'high');
  assert.deepEqual(record.matchedRuleIds, ['migrations']);
  assert.deepEqual(record.gates.requiredChecks, ['ci/schema']);
  assert.deepEqual(record.gates.migrationProofChecks, ['ci/migrate']);
  // The wanted human and security review are recorded as requirements, not as evidence that they passed.
  assert.equal(record.gates.human, true);
  assert.equal(record.gates.securityReview, true);
  assert.deepEqual(record.missingEvidence, ['check_missing:ci/schema', 'migration_proof_missing:ci/migrate']);

  const merged = lines.find((line) => line.includes('merged (aaaaaaa)'));
  assert.ok(merged, 'the merge decision is logged');
  assert.match(merged, /risk high policy [0-9a-f]+ head a{12} rules migrations missing /);
});

test('unknown diff evidence is recorded and never changes the outcome or carries forge text', async () => {
  const risked = await mergerFor(routesFor(), { MERGE_POLICY: JSON.stringify(policy()) });
  const store = await ledger('unknown-ledger.json');
  risked.merger.ledger = store;
  const lines = capture(risked.merger);
  risked.merger.forge.riskDiff = async () => ({
    status: 'unknown',
    reason: 'forge said boom https://forge.example/private',
  });
  const outcome = await risked.merger.handle(approvedEvent());

  assert.equal(outcome, 'merged');
  const record = store.riskRecords.get(prKey(repo, 34));
  assert.equal(record.severity, 'unknown');
  assert.equal(record.mergeBase, null);
  assert.deepEqual(record.matchedRuleIds, []);
  assert.equal(record.gates.human, true);
  assert.deepEqual(record.missingEvidence, ['diff_unknown']);
  assert.ok(!JSON.stringify(record).includes('boom'));
  assert.ok(!lines.some((line) => line.includes('boom')));
});

test('a changed policy revision is logged again for the same head, a repeated one is not', async () => {
  const risked = await mergerFor(routesFor(HEAD, { ci: false }), { MERGE_POLICY: JSON.stringify(policy('a')) });
  const store = await ledger('policy-ledger.json');
  risked.merger.ledger = store;
  const lines = capture(risked.merger);
  risked.merger.forge.riskDiff = async (_repository, _number, head) => completeDiff(head);
  risked.merger.forge.riskCommitStatus = async (_repository, sha) => ({ sha, total_count: 0, statuses: [] });

  assert.equal(await risked.merger.handle(approvedEvent()), 'ci_not_green');
  const firstRevision = store.riskRecords.get(prKey(repo, 34)).policyRevision;

  const changed = await mergerFor(routesFor(HEAD, { ci: false }), {
    MERGE_POLICY: JSON.stringify(policy('b')),
  });
  const changedPolicy = changed.config.mergePolicy.get(repo);
  assert.notEqual(changedPolicy.risk.revision, firstRevision);
  risked.merger.config.mergePolicy.set(repo, changedPolicy);
  assert.equal(await risked.merger.handle(approvedEvent()), 'ci_not_green');
  assert.equal(await risked.merger.handle(approvedEvent()), 'ci_not_green');

  const refusals = lines.filter((line) => line.includes('not merged: ci_not_green'));
  assert.equal(refusals.length, 2, 'one line per policy revision, none for the repeated decision');
  assert.match(refusals[0], /risk high policy [0-9a-f]+ head a{12} rules a /);
  assert.match(refusals[1], /risk high policy [0-9a-f]+ head a{12} rules b /);
  assert.equal(store.riskRecords.get(prKey(repo, 34)).policyRevision, changedPolicy.risk.revision);
});

test('a restart and a moved head recompute a fresh explanation instead of reusing the stored one', async () => {
  const file = join(ctx.dir, 'restart-ledger.json');
  const first = await mergerFor(routesFor(HEAD), { MERGE_POLICY: JSON.stringify(policy()) });
  first.merger.ledger = await ledger('restart-ledger.json');
  first.merger.forge.riskDiff = async (_repository, _number, head) => completeDiff(head);
  first.merger.forge.riskCommitStatus = async (_repository, sha) => ({ sha, total_count: 0, statuses: [] });
  assert.equal(await first.merger.handle(approvedEvent()), 'merged');
  await first.merger.ledger.persist(ctx.clock);

  const restarted = new JobStore(file);
  await restarted.load();
  assert.equal(restarted.riskRecords.get(prKey(repo, 34)).head, HEAD);
  assert.equal(restarted.riskRecords.get(prKey(repo, 34)).severity, 'high');

  const second = await mergerFor(routesFor(OTHER_HEAD), { MERGE_POLICY: JSON.stringify(policy()) });
  second.merger.ledger = restarted;
  const seen = [];
  second.merger.forge.riskDiff = async (_repository, _number, head) => {
    seen.push(head);
    return { status: 'unknown', reason: 'read failed' };
  };
  assert.equal(await second.merger.handle(approvedEvent()), 'merged');

  assert.deepEqual(seen, [OTHER_HEAD]);
  const record = restarted.riskRecords.get(prKey(repo, 34));
  assert.equal(record.head, OTHER_HEAD);
  assert.equal(record.severity, 'unknown');
  assert.equal(record.mergeBase, null);
  assert.deepEqual(record.missingEvidence, ['diff_unknown']);
});

test('a throwing diff read is logged as a stable diagnostic and never changes the merge', async () => {
  const plain = await mergerFor(routesFor());
  const plainOutcome = await plain.merger.handle(approvedEvent());

  const risked = await mergerFor(routesFor(), { MERGE_POLICY: JSON.stringify(policy()) });
  const store = await ledger('diff-failure-ledger.json');
  risked.merger.ledger = store;
  const lines = capture(risked.merger);
  risked.merger.forge.riskDiff = async () => {
    throw new Error('SENSITIVE https://forge.example/private?token=SECRET');
  };
  const outcome = await risked.merger.handle(approvedEvent());

  assert.equal(outcome, plainOutcome);
  assert.equal(outcome, 'merged');
  assert.deepEqual(risked.forgejo.wrote(), plain.forgejo.wrote());
  assert.ok(lines.some((line) => line.includes('diff_read_failed')));
  assert.ok(!lines.some((line) => line.includes('SENSITIVE')));
  assert.deepEqual(store.riskRecords.get(prKey(repo, 34)).missingEvidence, ['diff_unknown']);
});

test('a throwing check read is logged as a stable diagnostic and the missing checks stay evidence', async () => {
  const plain = await mergerFor(routesFor());
  const plainOutcome = await plain.merger.handle(approvedEvent());

  const risked = await mergerFor(routesFor(), { MERGE_POLICY: JSON.stringify(policy()) });
  const store = await ledger('check-failure-ledger.json');
  risked.merger.ledger = store;
  const lines = capture(risked.merger);
  risked.merger.forge.riskDiff = async (_repository, _number, head) => completeDiff(head);
  risked.merger.forge.riskCommitStatus = async () => {
    throw new Error('SENSITIVE https://forge.example/private?token=SECRET');
  };
  const outcome = await risked.merger.handle(approvedEvent());

  assert.equal(outcome, plainOutcome);
  assert.deepEqual(risked.forgejo.wrote(), plain.forgejo.wrote());
  assert.ok(lines.some((line) => line.includes('checks_read_failed')));
  assert.ok(!lines.some((line) => line.includes('SENSITIVE')));
  assert.deepEqual(store.riskRecords.get(prKey(repo, 34)).missingEvidence, [
    'check_missing:ci/schema',
    'migration_proof_missing:ci/migrate',
  ]);
});

test('a nullish persistence rejection is logged as a stable code and the merge continues', async () => {
  const plain = await mergerFor(routesFor());
  const plainOutcome = await plain.merger.handle(approvedEvent());

  for (const rejection of [null, undefined]) {
    const risked = await mergerFor(routesFor(), { MERGE_POLICY: JSON.stringify(policy()) });
    const store = await ledger('persist-' + String(rejection) + '-ledger.json');
    risked.merger.ledger = store;
    const lines = capture(risked.merger);
    risked.merger.forge.riskDiff = async (_repository, _number, head) => completeDiff(head);
    risked.merger.forge.riskCommitStatus = async (_repository, sha) => ({ sha, total_count: 0, statuses: [] });
    const persist = store.persist.bind(store);
    let rejections = 0;
    store.persist = async (now) => {
      if (rejections++ === 0) throw rejection;
      return persist(now);
    };

    assert.equal(await risked.merger.handle(approvedEvent()), plainOutcome);
    assert.deepEqual(risked.forgejo.wrote(), plain.forgejo.wrote());
    assert.ok(
      lines.some((line) => line.includes('persist_failed')),
      'the advisory failure is logged instead of escaping the handler',
    );
  }
});

const collisionPolicy = () => ({
  'owner/hello': {
    deny: ['compose.yaml', '.github/**', 'docs/**/*.secret'],
    risk: {
      mode: 'advisory',
      rules: [
        {
          id: 'checks',
          severity: 'high',
          paths: ['db/migrations/**'],
          required_checks: ['a', 'b', 'a,check_missing:b'],
        },
      ],
      trusted_check_publishers: ['ci-bot'],
    },
  },
});

const statusOf = (names) => ({
  sha: HEAD,
  total_count: names.length,
  statuses: names.map((context) => ({ context, state: 'success', creator: { login: 'ci-bot' } })),
});

test('different missing evidence on the same head is logged again instead of sharing a dedupe key', async () => {
  const risked = await mergerFor(routesFor(HEAD, { ci: false }), {
    MERGE_POLICY: JSON.stringify(collisionPolicy()),
  });
  const store = await ledger('evidence-ledger.json');
  risked.merger.ledger = store;
  const lines = capture(risked.merger);
  risked.merger.forge.riskDiff = async (_repository, _number, head) => completeDiff(head);
  let reads = 0;
  risked.merger.forge.riskCommitStatus = async () =>
    reads++ === 0 ? statusOf(['a,check_missing:b']) : statusOf(['a', 'b']);

  assert.equal(await risked.merger.handle(approvedEvent()), 'ci_not_green');
  assert.equal(await risked.merger.handle(approvedEvent()), 'ci_not_green');

  const refusals = lines.filter((line) => line.includes('not merged: ci_not_green'));
  assert.equal(refusals.length, 2, 'both evidence lists are logged for the same head and policy revision');
});

test('real Forgejo adapter reports a failed compare read but not an incomplete compare', async () => {
  const plain = await mergerFor(routesFor());
  const plainOutcome = await plain.merger.handle(approvedEvent());
  assert.equal(plainOutcome, 'merged');

  for (const fail of [true, false]) {
    const routes = routesFor();
    routes['GET ' + API + '/pulls/34'] = {
      ...routes['GET ' + API + '/pulls/34'],
      merge_base: MERGE_BASE,
      changed_files: 1,
    };
    let reads = 0;
    routes['GET ' + API + '/compare/' + MERGE_BASE + '...' + HEAD] = () => {
      reads++;
      if (fail) throw new Error('SYNTHETIC_PRIVATE_COMPARE_FAILURE');
      return { files: [] }; // The adapter cannot establish completeness, but the read succeeded.
    };
    const risked = await mergerFor(routes, { MERGE_POLICY: JSON.stringify(policy()) });
    const store = await ledger('forgejo-compare-' + fail + '.json');
    risked.merger.ledger = store;
    const lines = capture(risked.merger);

    assert.equal(await risked.merger.handle(approvedEvent()), plainOutcome);
    assert.deepEqual(risked.forgejo.wrote(), plain.forgejo.wrote());
    assert.equal(reads, 1, 'uses the real adapter to read the pinned compare');
    assert.equal(lines.filter((line) => line.includes('diff_read_failed')).length, fail ? 1 : 0);
    assert.ok(!lines.some((line) => line.includes('SYNTHETIC_PRIVATE_COMPARE_FAILURE')));
    assert.deepEqual(store.riskRecords.get(prKey(repo, 34)).missingEvidence, ['diff_unknown']);
  }
});
