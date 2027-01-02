// @ts-nocheck -- the merge fixtures are deliberately loose, like direct-merge and reviewer-family-merge
// REPO_CONTRACT_GATE (#1616): the contract on the base branch adds requirements to a merge every other guard allows, and never releases one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { touchesContract } from '#src/agent/contract-gate.js';
import { loadConfig } from '#src/config.js';
import {
  API,
  approvedEvent,
  env,
  goodRoutes,
  mergerFor,
  REVIEWER,
  repo,
  VERDICT_OK,
  withMerge,
} from './helpers/direct.ts';

const HEAD = 'cafe0000cafe'.padEnd(40, '0');
const BASE = 'b'.repeat(40);
const NEW_BASE = 'd'.repeat(40);
const PATH = '.forgehands/contract.yaml';
const CHECKS = 'version: 1\nrequired_checks: [ci/schema]\n';
const SECURITY = 'version: 1\nreview_roles: [security]\n';

// `contracts` is what the file says per commit: a text, or an Error for a failed read. A commit that is not listed has no file.
async function gate({
  contracts = {},
  files = ['README.md'],
  statuses = [],
  comments = [],
  extra = {},
  publishers = ['ci-bot'],
  over = {},
} = {}) {
  const pull = (base = BASE) => ({
    state: 'open',
    merged: false,
    mergeable: true,
    title: 'Fix it',
    head: { ref: 'ai/issue-26', sha: HEAD },
    base: { ref: 'main', sha: base },
    labels: [{ name: 'ai:approved' }],
  });
  const routes = goodRoutes({
    ['GET ' + API + '/pulls/34']: pull(),
    ['GET ' + API + '/commits/' + HEAD + '/status']: { state: 'success', total_count: 2 },
    ['GET ' + API + '/pulls/34/files']: files.map((filename) => ({ filename })),
    ['GET ' + API + '/git/commits/' + HEAD]: { created: '2026-11-15T10:00:00Z' },
    ['GET ' + API + '/issues/34/comments']: [
      { created_at: '2026-11-15T11:00:00Z', user: { login: 'openhands' }, body: VERDICT_OK },
      ...comments,
    ],
    ...over,
  });
  const merge = {
    [repo]: { deny: [], ...(publishers ? { risk: { rules: [], trusted_check_publishers: publishers } } : {}) },
  };
  const made = await mergerFor(routes, {
    REPO_CONTRACT_GATE: '1',
    SECURITY_REVIEWERS: REVIEWER,
    MERGE_POLICY: JSON.stringify(merge),
    ...extra,
  });
  const reads = [];
  made.merger.forge.readFile = async (_repository, path, ref) => {
    assert.equal(path, PATH);
    reads.push(ref);
    const text = contracts[ref];
    if (text instanceof Error) throw text;
    return text === undefined ? null : { sha: 'c'.repeat(40), content: Buffer.from(text).toString('base64') };
  };
  made.merger.forge.riskCommitStatus = async (_repository, sha) => ({ sha, total_count: statuses.length, statuses });
  const merged = () => made.forgejo.wrote().includes('POST /pulls/34/merge');
  const remarks = () =>
    made.forgejo.calls
      .filter((call) => call.method === 'POST' && call.path === API + '/issues/34/comments')
      .map((call) => call.body.body);
  return { ...made, reads, merged, remarks, pull, run: () => made.merger.handle(approvedEvent()) };
}
const passed = (login = 'ci-bot', status = 'success') => [{ context: 'ci/schema', status, creator: { login } }];
const security = (word, login = REVIEWER) => ({
  created_at: '2026-11-15T12:00:00Z',
  user: { login },
  body: '## Security review: ' + word + '\n\nCommit ' + HEAD.slice(0, 8),
});

test('contract gate: it is off by default, and then the contract is not even read', async () => {
  assert.equal(loadConfig(env(withMerge())).repoContractGate, false);
  assert.throws(() => loadConfig(env(withMerge({ REPO_CONTRACT_GATE: 'yes' }))), /REPO_CONTRACT_GATE must be 0 or 1/);
  const t = await gate({ contracts: { [BASE]: CHECKS }, extra: { REPO_CONTRACT_GATE: undefined } });
  assert.equal(await t.run(), 'merged');
  assert.deepEqual(t.reads, []);
});

test('contract gate: a repository without a contract, or a forge without file reads, merges as before', async () => {
  const absent = await gate();
  assert.equal(await absent.run(), 'merged');
  assert.deepEqual(absent.reads, [BASE]);
  const unsupported = await gate({ contracts: { [BASE]: CHECKS } });
  unsupported.merger.forge.readFile = undefined;
  assert.equal(await unsupported.run(), 'merged');
});

test('contract gate: a required check waits without a comment until a trusted publisher reports success', async () => {
  for (const statuses of [[], passed('openhands'), passed('ci-bot', 'pending')]) {
    const t = await gate({ contracts: { [BASE]: CHECKS }, statuses });
    assert.equal(await t.run(), 'contract_checks_missing');
    assert.equal(t.merged(), false);
    assert.deepEqual(t.remarks(), []);
  }
  const ok = await gate({ contracts: { [BASE]: CHECKS }, statuses: passed() });
  assert.equal(await ok.run(), 'merged');
});

test('contract gate: required checks without trusted publishers go to a human, once per head', async () => {
  const t = await gate({ contracts: { [BASE]: CHECKS }, statuses: passed(), publishers: null });
  assert.equal(await t.run(), 'contract_human');
  assert.equal(await t.run(), 'contract_human');
  assert.equal(t.merged(), false);
  assert.equal(t.remarks().length, 1);
  assert.match(t.remarks()[0], /trusted_check_publishers/);
});

test('contract gate: an invalid or unreadable contract goes to a human', async () => {
  for (const [contract, code] of [
    ['version: 2\n', /unsupported_version/],
    ['version: 1\nskip_review: true\n', /unknown_key/],
    [new Error('HTTP 503'), /read_failed/],
  ]) {
    const t = await gate({ contracts: { [BASE]: contract } });
    assert.equal(await t.run(), 'contract_human');
    assert.equal(t.merged(), false);
    assert.match(t.remarks()[0], code);
  }
});

test('contract gate: a base commit that is not known exactly goes to a human', async () => {
  const t = await gate();
  const pull = { ...t.pull(), base: { ref: 'main' } };
  const unpinned = await gate({ over: { ['GET ' + API + '/pulls/34']: pull } });
  assert.equal(await unpinned.run(), 'contract_human');
  assert.match(unpinned.remarks()[0], /base_not_pinned/);
});

test('contract gate: the security role needs an OK from a trusted reviewer of this commit', async () => {
  const contracts = { [BASE]: SECURITY };
  assert.equal(await (await gate({ contracts, comments: [security('OK')] })).run(), 'merged');

  for (const comments of [[], [security('CONCERNS')], [security('OK', 'openhands')]]) {
    const t = await gate({ contracts, comments });
    assert.equal(await t.run(), 'contract_human');
    assert.equal(t.merged(), false);
  }
  const open = await gate({ contracts, comments: [security('OK')], extra: { SECURITY_REVIEWERS: undefined } });
  assert.equal(await open.run(), 'contract_human', 'without an allowlist the comment proves nothing');

  const running = await gate({ contracts });
  running.merger.securityPending = () => true;
  assert.equal(await running.run(), 'awaiting_security_review');
  assert.deepEqual(running.remarks(), []);
});

test('contract gate: a role ForgeHands has no evidence for goes to a human', async () => {
  const t = await gate({ contracts: { [BASE]: 'version: 1\nreview_roles: [legal]\n' } });
  assert.equal(await t.run(), 'contract_human');
  assert.match(t.remarks()[0], /`legal`/);
});

test('contract gate: a pull request that weakens or renames the contract goes to a human, and its own version never governs it', async () => {
  for (const head of ['version: 1\n', undefined]) {
    const t = await gate({ contracts: { [BASE]: CHECKS, [HEAD]: head }, files: [PATH], statuses: passed() });
    assert.equal(await t.run(), 'contract_human');
    assert.equal(t.merged(), false);
    assert.match(t.remarks()[0], /weakens the contract/);
  }
  const renamed = await gate({
    contracts: { [BASE]: CHECKS },
    statuses: passed(),
    over: { ['GET ' + API + '/pulls/34/files']: [{ filename: 'old.yaml', previous_filename: PATH }] },
  });
  assert.equal(await renamed.run(), 'contract_human');
  const stricter = await gate({
    contracts: { [BASE]: CHECKS, [HEAD]: 'version: 1\nrequired_checks: [ci/schema, ci/new]\n' },
    files: [PATH],
    statuses: passed(),
  });
  assert.equal(
    await stricter.run(),
    'merged',
    'adding a requirement is not weakening, and it governs the next pull request',
  );
});

test('contract gate: a branch cut before the contract existed is governed by it but does not count as weakening it', async () => {
  const t = await gate({ contracts: { [BASE]: CHECKS }, statuses: passed() });
  assert.equal(await t.run(), 'merged');
  assert.deepEqual(t.reads, [BASE]);
  assert.equal(touchesContract(['a', 'b'], 2), true, 'a cut-off file list may hide the contract');
  assert.equal(touchesContract(['a'], 2), false);
});

test('contract gate: a base branch that moves to a stricter contract before the merge is judged again', async () => {
  const t = await gate({ contracts: { [NEW_BASE]: CHECKS } });
  let reads = 0;
  const moving = await gate({
    contracts: { [NEW_BASE]: CHECKS },
    over: { ['GET ' + API + '/pulls/34']: () => t.pull(reads++ === 0 ? BASE : NEW_BASE) },
  });
  assert.equal(await moving.run(), 'contract_checks_missing');
  assert.deepEqual(moving.reads, [BASE, NEW_BASE]);
  assert.equal(moving.merged(), false);
});

test('contract gate: a fulfilled contract never releases what an operator guard refuses', async () => {
  const contracts = { [BASE]: CHECKS };
  const denied = await gate({
    contracts,
    statuses: passed(),
    extra: { MERGE_POLICY: JSON.stringify({ [repo]: { deny: ['README.md'] } }) },
  });
  assert.equal(await denied.run(), 'protected_paths');
  const red = await gate({
    contracts,
    statuses: passed(),
    over: { ['GET ' + API + '/commits/' + HEAD + '/status']: { state: 'pending', total_count: 2 } },
  });
  assert.equal(await red.run(), 'ci_not_green');
  assert.equal(denied.merged() || red.merged(), false);
});
