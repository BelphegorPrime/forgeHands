// The repository engineering contract (#1616): read from a pinned base commit, added to the operator floor, never able to weaken it.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  composeRepoContract,
  parseRepoContract,
  readRepoContract,
  REPO_CONTRACT_PATH,
  weakeningReasons,
} from '#src/agent/repo-contract.js';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const floor = { requiredChecks: ['ci/test'], reviewRoles: ['maintainer'], reviewMinChangedFiles: 20 };

// A fake forge that serves files per commit, like the contents API: a missing commit or path reads as null.
function fakeForge(files: Record<string, Record<string, string>>) {
  const calls: { path: string; ref: string }[] = [];
  return {
    calls,
    readFile: async (_repository: string, path: string, ref: string) => {
      calls.push({ path, ref });
      const text = files[ref]?.[path];
      if (text === undefined) return null;
      return { sha: 'c'.repeat(40), content: Buffer.from(text, 'utf8').toString('base64') };
    },
  };
}

const contractText = (extra = '') =>
  [
    'version: 1',
    'required_checks: [ci/schema, ci/test]',
    'review_roles: [security]',
    'thresholds:',
    '  review_min_changed_files: 10',
    extra,
  ]
    .filter(Boolean)
    .join('\n') + '\n';

test('repository contract: a missing contract at the pinned base keeps the legacy floor only', async () => {
  const read = await readRepoContract(fakeForge({ [BASE]: {} }), 'owner/repo', BASE);
  assert.deepEqual(read, { status: 'absent' });
  const effective = composeRepoContract(floor, read);
  assert.deepEqual(effective.requiredChecks, ['ci/test']);
  assert.deepEqual(effective.reviewRoles, ['maintainer']);
  assert.equal(effective.reviewMinChangedFiles, 20);
  assert.equal(effective.hold, null);
});

test('repository contract: a forge without file reads keeps the legacy floor and reads nothing', async () => {
  const read = await readRepoContract({}, 'owner/repo', BASE);
  assert.deepEqual(read, { status: 'unsupported' });
  assert.equal(composeRepoContract(floor, read).hold, null);
});

test('repository contract: a valid contract adds checks and roles to the operator floor', async () => {
  const forge = fakeForge({ [BASE]: { [REPO_CONTRACT_PATH]: contractText() } });
  const effective = composeRepoContract(floor, await readRepoContract(forge, 'owner/repo', BASE));
  assert.deepEqual(effective.requiredChecks, ['ci/schema', 'ci/test']);
  assert.deepEqual(effective.reviewRoles, ['maintainer', 'security']);
  assert.equal(effective.hold, null);
});

test('repository contract: a threshold takes the stricter of the operator floor and the contract', async () => {
  const forge = fakeForge({ [BASE]: { [REPO_CONTRACT_PATH]: contractText() } });
  const stricter = composeRepoContract(floor, await readRepoContract(forge, 'owner/repo', BASE));
  assert.equal(stricter.reviewMinChangedFiles, 10);
  const loose = composeRepoContract(floor, parseAsRead('version: 1\nthresholds:\n  review_min_changed_files: 50\n'));
  assert.equal(loose.reviewMinChangedFiles, 20, 'a contract cannot raise the operator threshold');
});

test('repository contract: an invalid contract holds the merge and keeps the operator floor', async () => {
  const cases = [
    ['version: 2\n', 'unsupported_version'],
    ['version: 1\nrequired_checks: [ci/test]\nsecurity_bypass: true\n', 'unknown_key'],
    ['version: 1\nrequired_checks: ["${CI_TOKEN}"]\n', 'required_checks_name_invalid'],
    ['version: 1\nreview_roles: "security"\n', 'review_roles_invalid'],
    ['version: 1\nthresholds:\n  review_min_changed_files: 0\n', 'threshold_invalid'],
    ['version: 1\nrequired_checks: [a]\nrequired_checks: [b]\n', 'yaml_invalid'],
    ['version: 1\nrequired_checks: &a [x]\nreview_roles: *a\n', 'yaml_invalid'],
    ['- not\n- an object\n', 'not_an_object'],
    ['version: 1\n[broken', 'yaml_invalid'],
  ];
  for (const [text, reason] of cases) {
    const parsed = parseRepoContract(text);
    assert.equal(parsed.ok, false, text);
    const effective = composeRepoContract(floor, { status: 'invalid', reason: parsed.ok ? '' : parsed.reason });
    assert.equal(effective.hold, reason, text);
    assert.deepEqual(effective.requiredChecks, ['ci/test'], 'the floor still applies');
  }
});

test('repository contract: documentation paths refuse traversal, absolute paths and backslashes', () => {
  for (const path of ['../secret', '/etc/passwd', 'docs\\x.md', 'docs//x.md', 'docs/../x.md']) {
    const parsed = parseRepoContract(
      `version: 1\ndocumentation:\n  - path: ${JSON.stringify(path)}\n    covers: [src/]\n`,
    );
    assert.equal(parsed.ok, false, path);
  }
  const ok = parseRepoContract('version: 1\ndocumentation:\n  - path: README.md\n    covers: [src/config.ts]\n');
  assert.equal(ok.ok, true);
});

test('repository contract: reads only the pinned full commit, never a branch name', async () => {
  const forge = fakeForge({ master: { [REPO_CONTRACT_PATH]: contractText() }, [BASE]: {} });
  assert.deepEqual(await readRepoContract(forge, 'owner/repo', 'master'), {
    status: 'invalid',
    reason: 'base_not_pinned',
  });
  assert.equal(forge.calls.length, 0, 'a branch name is refused before any read');
});

test('repository contract: a stale or newer head does not change what the pinned base says', async () => {
  const forge = fakeForge({
    [BASE]: { [REPO_CONTRACT_PATH]: contractText() },
    [HEAD]: { [REPO_CONTRACT_PATH]: 'version: 1\n' },
  });
  const pinned = await readRepoContract(forge, 'owner/repo', BASE);
  assert.equal(pinned.status, 'valid');
  assert.equal(forge.calls[forge.calls.length - 1]?.ref, BASE);
});

test('repository contract: a failed read holds the merge instead of dropping the contract', async () => {
  const forge = {
    readFile: async () => {
      throw new Error('HTTP 503');
    },
  };
  const read = await readRepoContract(forge, 'owner/repo', BASE);
  assert.deepEqual(read, { status: 'invalid', reason: 'read_failed' });
  assert.equal(composeRepoContract(floor, read).hold, 'read_failed');
});

test('repository contract: a contract that is not UTF-8 text or is too large is held', async () => {
  const binary = {
    readFile: async () => ({ sha: 'c'.repeat(40), content: Buffer.from([0xff, 0xfe, 0x00]).toString('base64') }),
  };
  assert.deepEqual(await readRepoContract(binary, 'owner/repo', BASE), {
    status: 'invalid',
    reason: 'not_text_or_too_large',
  });
  const big = 'version: 1\n# ' + 'x'.repeat(65 * 1024) + '\n';
  const large = await readRepoContract(fakeForge({ [BASE]: { [REPO_CONTRACT_PATH]: big } }), 'owner/repo', BASE);
  assert.deepEqual(large, { status: 'invalid', reason: 'not_text_or_too_large' });
});

test('repository contract: a candidate head that removes a required check is refused as weakening', async () => {
  const base = parseAsRead(contractText());
  const head = parseAsRead(
    'version: 1\nrequired_checks: [ci/test]\nreview_roles: [security]\nthresholds:\n  review_min_changed_files: 10\n',
  );
  assert.deepEqual(weakeningReasons(base, head), ['required_check_removed']);
});

test('repository contract: a candidate head cannot delete, raise or empty its governing contract', async () => {
  const base = parseAsRead(contractText());
  assert.deepEqual(weakeningReasons(base, { status: 'absent' }), ['contract_removed']);
  assert.deepEqual(weakeningReasons(base, { status: 'invalid', reason: 'yaml_invalid' }), ['contract_unreadable']);
  assert.deepEqual(
    weakeningReasons(
      base,
      parseAsRead('version: 1\nrequired_checks: [ci/schema, ci/test]\nreview_roles: [security]\n'),
    ),
    ['threshold_raised'],
  );
  assert.deepEqual(
    weakeningReasons(
      base,
      parseAsRead(
        'version: 1\nrequired_checks: [ci/schema, ci/test]\nreview_roles: [security]\nthresholds:\n  review_min_changed_files: 50\n',
      ),
    ),
    ['threshold_raised'],
  );
});

test('repository contract: a candidate head that only adds requirements is not weakening', () => {
  const base = parseAsRead(contractText('documentation:\n  - path: README.md\n    covers: [src/config.ts]\n'));
  const head = parseAsRead(
    'version: 1\nrequired_checks: [ci/schema, ci/test, ci/extra]\nreview_roles: [security, legal]\nthresholds:\n  review_min_changed_files: 5\ndocumentation:\n  - path: README.md\n    covers: [src/config.ts, src/types.ts]\n',
  );
  assert.deepEqual(weakeningReasons(base, head), []);
  assert.deepEqual(weakeningReasons({ status: 'absent' }, head), [], 'a base without a contract has nothing to weaken');
});

test('repository contract: a candidate head that drops a documentation mapping is refused', () => {
  const base = parseAsRead(contractText('documentation:\n  - path: README.md\n    covers: [src/config.ts]\n'));
  const dropped = parseAsRead(contractText());
  assert.deepEqual(weakeningReasons(base, dropped), ['documentation_removed']);
  const narrowed = parseAsRead(contractText('documentation:\n  - path: README.md\n    covers: []\n'));
  assert.deepEqual(weakeningReasons(base, narrowed), ['documentation_coverage_removed']);
});

test("repository contract: this repository's own contract is valid, names only existing paths and adds no merge requirement", () => {
  const root = new URL('../', import.meta.url);
  const parsed = parseRepoContract(readFileSync(new URL(REPO_CONTRACT_PATH, root), 'utf8'));
  assert.ok(parsed.ok, parsed.ok ? '' : parsed.reason);
  const { documentation, requiredChecks, reviewRoles, reviewMinChangedFiles } = parsed.contract;
  assert.ok(documentation.length > 0);
  for (const path of documentation.flatMap((mapping) => [mapping.path, ...mapping.covers]))
    assert.ok(existsSync(new URL(path, root)), path + ' does not exist: update .forgehands/contract.yaml');
  assert.deepEqual([requiredChecks, reviewRoles, reviewMinChangedFiles], [[], [], undefined]);
});

function parseAsRead(text: string) {
  const parsed = parseRepoContract(text);
  return parsed.ok
    ? { status: 'valid' as const, contract: parsed.contract }
    : { status: 'invalid' as const, reason: parsed.reason };
}
