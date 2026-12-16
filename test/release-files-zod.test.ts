import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { planKey } from '../src/release/plan-intake.ts';
import { decodeSession } from '../src/release/plan-agent.ts';
import {
  decodeChildAttempt,
  decodeCompletedTicket,
  decodeSelectedIds,
  decodeSelectionEnvelope,
} from '../src/release/plan-completion.ts';
import {
  decodeProposalRecord,
  decodeProposalSourceCommit,
  readReleasePlanProposal,
  saveReleasePlanProposal,
} from '../src/release/plan-proposal-store.ts';
import { parseReleasePlanRequest } from '../src/release/plan-request.ts';
import { decodeLockFile, decodeVersionFile, renderVersionedReleaseFiles } from '../src/release/rc-proposal-files.ts';

const repository = 'acme/app';
const issue = 17;
const sha = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const body = 'Version: 1.1.0\nTheme: Queue\nMax features: 2\nOff limits: API\nBreaking: no';
const request = (() => {
  const parsed = parseReleasePlanRequest(body);
  assert.equal(parsed.status, 'parsed');
  return parsed.request;
})();
const features = [
  { title: 'Retry view', reason: 'Shows retries', size: 'S', breaking: false },
  { title: 'Status filters', reason: 'Filters only', size: 'M', breaking: false },
];

// mkdtemp creates the directory with mode 0700, which the plan store requires.
const privateDirectory = () => mkdtemp(join(tmpdir(), 'forgehands-release-zod-'));

test('a saved proposal record with its version, baseline and digest is accepted', () => {
  const saved = { version: 1, baseline: '1.0.0', features: [], digest };
  assert.deepEqual(decodeProposalRecord(saved), { ok: true, value: saved });
  assert.equal(decodeProposalRecord({ ...saved, sourceCommit: sha }).ok, true);
});

test('a saved proposal with the wrong version or a non-string baseline is rejected with its path and code', () => {
  assert.deepEqual(decodeProposalRecord({ version: 2, baseline: '1.0.0' }), {
    ok: false,
    issues: [{ path: ['version'], code: 'unexpected_value' }],
  });
  assert.deepEqual(decodeProposalRecord({ version: 1, baseline: 100 }), {
    ok: false,
    issues: [{ path: ['baseline'], code: 'invalid_type' }],
  });
  assert.deepEqual(decodeProposalRecord([1, 2]), { ok: false, issues: [{ path: [], code: 'invalid_type' }] });
});

test('a saved source commit that is null or not a string is rejected at the sourceCommit path', () => {
  assert.equal(decodeProposalSourceCommit({ version: 1 }).ok, true);
  assert.deepEqual(decodeProposalSourceCommit({ sourceCommit: null }), {
    ok: false,
    issues: [{ path: ['sourceCommit'], code: 'invalid_type' }],
  });
});

test('a saved selection envelope is accepted only as version, digest and a list of ids', () => {
  assert.equal(decodeSelectionEnvelope(digest)([1, digest, ['f1']]).ok, true);
  assert.equal(decodeSelectionEnvelope(digest)([1, digest, ['f1'], 'extra']).ok, false);
  assert.equal(decodeSelectionEnvelope(digest)([1, 'c'.repeat(64), ['f1']]).ok, false);
  assert.equal(decodeSelectionEnvelope(digest)(null).ok, false);
});

test('a selected feature id list rejects duplicates, unknown ids and ids outside the feature pattern', () => {
  const known = new Set(['f1', 'f2']);
  assert.equal(decodeSelectedIds(known, 2)(['f1', 'f2']).ok, true);
  assert.deepEqual(decodeSelectedIds(known, 2)(['f1', 'f1']).ok, false);
  assert.deepEqual(decodeSelectedIds(known, 2)(['f3']).ok, false);
  const malformed = decodeSelectedIds(known, 2)(['f21']);
  assert.equal(malformed.ok, false);
  assert.deepEqual(malformed.ok ? null : malformed.issues[0], { path: [0], code: 'invalid_format' });
  assert.equal(decodeSelectedIds(known, 1)(['f1', 'f2']).ok, false);
});

test('a child attempt receipt is accepted only with its version, digest, feature id and a positive milestone', () => {
  assert.equal(decodeChildAttempt(digest, 'f1')([1, digest, 'f1', 7]).ok, true);
  assert.deepEqual(decodeChildAttempt(digest, 'f2')([1, digest, 'f1', 7]), {
    ok: false,
    issues: [{ path: [2], code: 'unexpected_value' }],
  });
  assert.deepEqual(decodeChildAttempt(digest, 'f1')([1, digest, 'f1', 0]), {
    ok: false,
    issues: [{ path: [3], code: 'unexpected_value' }],
  });
  assert.equal(decodeChildAttempt(digest, 'f1')([1, digest, 'f1']).ok, false);
});

test('a created release ticket receipt needs the same digest and a positive number', () => {
  assert.deepEqual(decodeCompletedTicket(digest)({ digest, number: 42 }), {
    ok: true,
    value: { digest, number: 42 },
  });
  assert.deepEqual(decodeCompletedTicket(digest)({ digest, number: '42' }), {
    ok: false,
    issues: [{ path: ['number'], code: 'invalid_type' }],
  });
});

test('a saved plan agent session is accepted only with a valid conversation id, commit and baseline', () => {
  const session = { id: 'conv-1', profile: 'release', commit: sha, baseline: '1.0.0' };
  assert.equal(decodeSession(session).ok, true);
  assert.deepEqual(decodeSession({ ...session, id: 'bad id!' }), {
    ok: false,
    issues: [{ path: ['id'], code: 'invalid_format' }],
  });
  assert.deepEqual(decodeSession({ ...session, commit: 'ABC' }), {
    ok: false,
    issues: [{ path: ['commit'], code: 'invalid_format' }],
  });
  assert.deepEqual(decodeSession({ ...session, baseline: 1 }), {
    ok: false,
    issues: [{ path: ['baseline'], code: 'invalid_type' }],
  });
});

test('a plan agent session that is not an object is rejected without echoing its content', () => {
  const result = decodeSession('SECRET-VALUE');
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET-VALUE/);
});

test('a version file keeps every key it had when its version is rewritten', () => {
  const source = JSON.stringify({ version: '1.0.0', name: 'app', custom: { keep: true } }, null, 2) + '\n';
  const files = new Map([
    ['package.json', source],
    ['CHANGELOG.md', '# Changelog\n\n## 1.0.0 - 2026-01-01\n\n- old\n'],
  ]);
  const result = renderVersionedReleaseFiles(
    {
      versionFiles: ['package.json'],
      changelogPath: 'CHANGELOG.md',
      files,
      commits: [{ sha, subject: 'fix: retry the queue' }],
      releaseRelevantChanges: true,
    },
    '1.0.0',
    '1.0.1',
  );
  assert.equal(result.status, 'planned');
  assert.deepEqual(JSON.parse(result.files.get('package.json')!), {
    version: '1.0.1',
    name: 'app',
    custom: { keep: true },
  });
});

test('a version file with the wrong version type or a non-object packages entry is rejected', () => {
  assert.deepEqual(decodeVersionFile('1.0.0')({ version: 2 }), {
    ok: false,
    issues: [{ path: ['version'], code: 'unexpected_value' }],
  });
  assert.deepEqual(decodeLockFile('1.0.0')({ version: '1.0.0', packages: [] }), {
    ok: false,
    issues: [{ path: ['packages'], code: 'invalid_type' }],
  });
  assert.deepEqual(decodeLockFile('1.0.0')({ version: '1.0.0', packages: { '': { version: '0.9.0' } } }), {
    ok: false,
    issues: [{ path: ['packages', '', 'version'], code: 'unexpected_value' }],
  });
});

test('a lock file whose root package version is stale blocks the release instead of being rewritten', () => {
  const source = JSON.stringify({ version: '1.0.0', packages: { '': { version: '0.9.0' } } }, null, 2) + '\n';
  const files = new Map([
    ['package-lock.json', source],
    ['CHANGELOG.md', '# Changelog\n\n## 1.0.0 - 2026-01-01\n\n- old\n'],
  ]);
  const result = renderVersionedReleaseFiles(
    {
      versionFiles: ['package-lock.json'],
      changelogPath: 'CHANGELOG.md',
      files,
      commits: [{ sha, subject: 'fix: x' }],
      releaseRelevantChanges: true,
    },
    '1.0.0',
    '1.0.1',
  );
  assert.deepEqual(result, { status: 'blocked', reason: 'unsupported_or_stale_version_file' });
});

test('a release candidate whose version file is not JSON is blocked, not thrown', () => {
  const files = new Map([
    ['package.json', '{not json'],
    ['CHANGELOG.md', '# Changelog\n\n## 1.0.0 - 2026-01-01\n\n- old\n'],
  ]);
  const result = renderVersionedReleaseFiles(
    {
      versionFiles: ['package.json'],
      changelogPath: 'CHANGELOG.md',
      files,
      commits: [{ sha, subject: 'fix: x' }],
      releaseRelevantChanges: true,
    },
    '1.0.0',
    '1.0.1',
  );
  assert.deepEqual(result, { status: 'blocked', reason: 'unsupported_or_stale_version_file' });
});

test('a proposal read with no saved proposal slot falls back to missing, as before', async () => {
  const directory = await privateDirectory();
  try {
    await writeFile(
      join(directory, planKey(repository, issue) + '.request'),
      JSON.stringify({
        version: 1,
        kind: 'release-plan-request',
        repository,
        issue,
        plan: request,
      }),
      { mode: 0o600 },
    );
    assert.deepEqual(await readReleasePlanProposal(directory, repository, issue, request), {
      status: 'blocked',
      reason: 'release_plan_proposal_missing',
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a saved proposal with a null source commit is reported as a mismatch and a bad record as missing', async () => {
  const directory = await privateDirectory();
  try {
    await writeFile(
      join(directory, planKey(repository, issue) + '.request'),
      JSON.stringify({
        version: 1,
        kind: 'release-plan-request',
        repository,
        issue,
        plan: request,
      }),
      { mode: 0o600 },
    );
    const proposal = join(directory, planKey(repository, issue) + '.proposal');
    await writeFile(
      proposal,
      JSON.stringify({ version: 1, baseline: '1.0.0', features: [], digest, sourceCommit: null }),
      {
        mode: 0o600,
      },
    );
    assert.deepEqual(await readReleasePlanProposal(directory, repository, issue, request), {
      status: 'blocked',
      reason: 'release_plan_proposal_mismatch',
    });
    await writeFile(proposal, JSON.stringify({ version: 1, baseline: 1 }), { mode: 0o600 });
    assert.deepEqual(await readReleasePlanProposal(directory, repository, issue, request), {
      status: 'blocked',
      reason: 'release_plan_proposal_missing',
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a valid saved proposal is read back and bound to its digest', async () => {
  const directory = await privateDirectory();
  try {
    await writeFile(
      join(directory, planKey(repository, issue) + '.request'),
      JSON.stringify({
        version: 1,
        kind: 'release-plan-request',
        repository,
        issue,
        plan: request,
      }),
      { mode: 0o600 },
    );
    const saved = await saveReleasePlanProposal(directory, { repository, issue, request, baseline: '1.0.0', features });
    assert.equal(saved.status, 'proposed');
    const read = await readReleasePlanProposal(directory, repository, issue, request);
    assert.equal(read.status, 'proposed');
    assert.equal(read.digest, saved.digest);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
