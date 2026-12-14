// The risk assessment hands the merge decision the transient, verified diff paths beside the record it already returns.
// The paths are never serialised into the record or the ledger, and an unknown diff carries none at all.
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePullRisk, evaluatePullRiskDetailed } from '../src/agent/risk-assessment.ts';
import type { RiskChange, RiskDiff, RiskPolicy } from '../src/agent/risk-rules.ts';
import type { Forge, PullRequest } from '../src/types/forge.ts';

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
