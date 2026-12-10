import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOT, BOT_RULES, botEvent, buildCi, repo, reviewEnv, starts } from './helpers/direct.ts';

const sha = 'a'.repeat(40);
const record = { repository: repo, number: 12, issue: 0, sha, state: 'started' as const, at: 1 };

async function prompt(
  outcome: 'success' | 'failure' | 'changes',
  source: string,
  entry = record,
  ref = 'ai/revert-12',
) {
  const ciOutcome = outcome === 'failure' ? 'failure' : 'success';
  const { dispatcher, jobs } = await buildCi(
    { state: ciOutcome, total_count: 1 },
    {
      ...BOT,
      ...reviewEnv({ VERDICT_SOURCE: source }),
      BOT_FIX_ROUNDS: '1',
    },
  );
  if (entry.at) jobs.reverts.push(entry);
  const event = botEvent(ciOutcome, { ref, sha: 'b'.repeat(40) }, { ...BOT_RULES, fixRounds: 1 });
  assert.ok(event && (event.type === 'ci.success' || event.type === 'ci.failure'));
  if (outcome === 'changes') {
    event.type = 'pull_request.labeled';
    event.label = 'ai:changes';
    event.label_event = false;
    delete event.ci;
  }
  assert.equal((await dispatcher.enqueue(event, { wake: false })).status, 'queued');
  await dispatcher.tick();
  assert.equal(starts().length, 1);
  return starts()[0]!.body.initial_message.content[0].text;
}

function assertExactInverseProof(text: string): void {
  const rawDiff =
    'git --literal-pathspecs diff --raw -z --no-renames --no-ext-diff --no-textconv --ignore-submodules=none --no-abbrev --no-relative';
  const formatCheck = text.indexOf('git rev-parse --show-object-format');
  const identityCheck = text.indexOf(`git rev-parse --verify --end-of-options "${sha}^{commit}"`);
  const firstDiff = text.indexOf(rawDiff);
  assert.ok(
    formatCheck >= 0 && formatCheck < identityCheck && identityCheck < firstDiff,
    'verify the ledger commit before the first diff',
  );
  assert.match(text, /SHA-1: 40; SHA-256: 64/);
  assert.match(text, /return exactly the ledger object ID, ignoring hex case/);
  assert.match(text, /stop before any diff; hand off without approval, edits, or push/);
  assert.ok(text.includes(`${rawDiff} ${sha}^1 ${sha} --`), 'enumerate original paths from raw records');
  assert.ok(text.includes(`${rawDiff} ${sha}^1 HEAD -- <reverted paths>`), 'compare first-parent objects and modes');
  assert.ok(text.includes(`${rawDiff} <PR merge base> HEAD --`), 'enumerate the entire PR diff');
  assert.match(text, /zero changed records/);
  assert.match(text, /any Git command fails/);
  assert.match(text, /not in the original path set/);
}

for (const source of ['comment', 'review']) {
  test(`exact revert review uses ledger proof and ${source} verdict`, async () => {
    const text = await prompt('success', source);
    assert.match(text, /original PR #12/);
    assertExactInverseProof(text);
    assert.match(text, /fast checks/);
    assert.match(text, /e2e\/red\.marker/);
    assert.match(text, source === 'review' ? /REQUEST_CHANGES/ : /Reviewed head:.*bbbb/);
    assert.doesNotMatch(text, /changelog|dependency update/);
  });
}

test('red CI repairs only the exact inverse', async () => {
  const text = await prompt('failure', 'comment');
  assert.match(text, /Repair only differences from the exact inverse/);
  assertExactInverseProof(text);
  assert.doesNotMatch(text, /changelog/);
});

test('requested changes cannot widen the revert repair', async () => {
  const text = await prompt('changes', 'comment');
  assert.match(text, /requested-changes round/);
  assert.match(text, /Repair only differences from the exact inverse/);
  assertExactInverseProof(text);
});

for (const [name, entry] of Object.entries({
  missing: { ...record, at: 0 },
  invalid: { ...record, sha: 'abc123' },
  injected: { ...record, sha: `${sha}\n` },
  foreign: { ...record, repository: 'other/hello' },
  wrong: { ...record, number: 13 },
})) {
  test(`${name} revert ledger source fails closed`, async () => {
    const text = await prompt('success', 'comment', entry);
    assert.match(text, /No valid ledger source/);
    assert.doesNotMatch(text, /changelog|git diff|## Verdict: OK|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\^1/);
  });
}

test('ordinary dependency review still checks changelogs', async () => {
  assert.match(await prompt('success', 'comment', record, 'renovate/lodash-4.x'), /changelog or release notes/);
});

test('red CI without ledger metadata cannot start a repair', async () => {
  const text = await prompt('failure', 'comment', { ...record, at: 0 });
  assert.match(text, /No valid ledger source/);
  assert.doesNotMatch(text, /Repair only differences|git diff|APPROVED/);
});
