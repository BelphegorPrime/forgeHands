// @ts-nocheck -- fixtures and fakes are deliberately loose; typing them is a follow-up (src/ is checked strictly).
// The audit of merge decisions and verified reverts: one record per decision on a head, none for a waiting state or a dry run.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { auditPolicyDigest, safeAudit } from '../src/agent/audit-context.ts';
import { mergeDecisionAudit } from '../src/agent/merge-audit.ts';
import { RevertKeeper } from '../src/agent/revert-keeper.ts';
import { JobStore } from '../src/store/jobs.ts';
import { approvedEvent, env, goodRoutes, mergerFor, quiet, repo, withMerge } from './helpers/direct.ts';

const merges = (events) => events.filter((entry) => entry.type === 'merge');

test('a merged pull request records one accepted merge event linked to its ticket and policy', async () => {
  const { merger } = await mergerFor(goodRoutes());
  const records = [];
  merger.audit = (input) => records.push(input);
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.equal(merges(records).length, 1);
  const [record] = merges(records);
  assert.equal(record.outcome, 'accepted');
  assert.equal(record.reasonCode, 'completed');
  assert.equal(record.correlationId, repo.toLowerCase() + '#26');
  assert.equal(record.pullRequest, 34);
  assert.equal(
    record.policyDigest,
    auditPolicyDigest('merge', { method: merger.config.mergeMethod, verdictSource: merger.config.verdictSource }),
  );
});

test('a repeated look at a merged head keeps one merge event in the ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-merge-'));
  try {
    const store = new JobStore(join(dir, 'jobs.json'), quiet);
    const { merger } = await mergerFor(goodRoutes());
    merger.audit = (input) => safeAudit(store, input, quiet);
    await merger.handle(approvedEvent());
    await merger.handle(approvedEvent());
    await store.persist(Date.UTC(2026, 0, 2));
    assert.equal(merges(store.auditSnapshot().events).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a dry run records no merge decision', async () => {
  const { merger } = await mergerFor(goodRoutes(), { DRY_RUN: '1' });
  const records = [];
  merger.audit = (input) => records.push(input);
  await merger.handle(approvedEvent());
  assert.deepEqual(merges(records), []);
});

test('a waiting state records nothing, and a refusal or a failed merge call records its outcome', () => {
  const decision = {
    repository: repo,
    number: 34,
    sha: 'a'.repeat(40),
    policyDigest: 'b'.repeat(64),
    occurredAt: Date.UTC(2026, 0, 2),
  };
  assert.equal(mergeDecisionAudit({ ...decision, outcome: 'awaiting_review' }), undefined);
  assert.equal(mergeDecisionAudit({ ...decision, outcome: 'not_approved' }), undefined);
  const refused = mergeDecisionAudit({ ...decision, outcome: 'held_label' });
  assert.equal(refused.outcome, 'rejected');
  assert.equal(refused.reasonCode, 'policy');
  assert.equal(refused.revision, 'a'.repeat(40));
  const failed = mergeDecisionAudit({ ...decision, outcome: 'merge_failed' });
  assert.equal(failed.outcome, 'unknown');
  assert.equal(failed.reasonCode, 'failed');
});

test('a verified revert is recorded once and correlated with the merge it undid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'audit-revert-'));
  try {
    const store = new JobStore(join(dir, 'jobs.json'), quiet);
    store.merges.push({
      repository: repo.toLowerCase(),
      number: 34,
      branch: 'ai/issue-26',
      sha: 'c'.repeat(40),
      merged_at: 1,
      two_keys: false,
    });
    const keeper = new RevertKeeper({
      config: { revertRateAlert: 0, revertRateMinMerges: 1 },
      jobs: store,
      logger: quiet,
      now: () => 2,
    });
    keeper.audit = (input) => safeAudit(store, input, quiet);
    await keeper.markRevertedMerge(repo, 34, 35);
    await keeper.markRevertedMerge(repo, 34, 35);
    await store.persist(2);
    const reverts = store.auditSnapshot().events.filter((entry) => entry.type === 'revert');
    assert.equal(reverts.length, 1);
    assert.equal(reverts[0].correlationId, repo.toLowerCase() + '#pr34');
    assert.equal(reverts[0].revision, 'c'.repeat(40));
    assert.deepEqual(reverts[0].evidence, [{ kind: 'pull_request', id: 35 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
