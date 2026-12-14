// @ts-nocheck -- the merge fixtures are deliberately loose, like direct-two-keys and direct-security-review
// The risk assessment hands the merge decision the transient, verified diff paths beside the record it already returns.
// The paths are never serialised into the record or the ledger, and an unknown diff carries none at all.
import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluatePullRisk, evaluatePullRiskDetailed } from '../src/agent/risk-assessment.ts';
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
