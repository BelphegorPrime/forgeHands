import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createDeliveryPublisher,
  type DeliveryArtifact,
  type DeliveryBinding,
  deliveryBranch,
} from '#src/delivery/publisher.js';
import { type GitRunner, spawnGit } from '#src/delivery/git.js';
import { type DeliveryPatchPolicy, parseDeliveryPatch } from '#src/delivery/patch.js';

const policy: DeliveryPatchPolicy = { allowedPaths: ['src/'], maxPatchBytes: 64 * 1024, maxFiles: 20 };

// Plain git for fixtures: the test process is not the publisher, so it may use ordinary git with a private home.
function git(cwd: string, args: string[], home: string): string {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  });
  if (result.status !== 0) throw new Error('fixture git failed: ' + args.join(' '));
  return result.stdout.trim();
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** A bare remote with a base commit on main, and a work clone that can make worker patches. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'fh-delivery-test-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  git(root, ['init', '--bare', '-q', '-b', 'main', remote], home);
  git(root, ['init', '-q', '-b', 'main', work], home);
  mkdirSync(join(work, 'src'));
  mkdirSync(join(work, 'docs'));
  writeFileSync(join(work, 'src/a.txt'), 'one\n');
  writeFileSync(join(work, 'src/b.txt'), 'two\n');
  writeFileSync(join(work, 'docs/readme.md'), 'docs\n');
  git(work, ['add', '-A'], home);
  git(work, ['commit', '-q', '-m', 'base'], home);
  git(work, ['push', '-q', remote, 'main'], home);
  const baseSha = git(work, ['rev-parse', 'HEAD'], home);
  return { root, home, remote, work, baseSha };
}

/** Runs worker edits in the work clone, returns the staged diff and restores the clone. */
function workerPatch(f: ReturnType<typeof fixture>, edit: (dir: string) => void): string {
  edit(f.work);
  git(f.work, ['add', '-A'], f.home);
  const patch =
    git(f.work, ['-c', 'diff.renames=true', 'diff', '--cached', '--no-ext-diff', '--no-color'], f.home) + '\n';
  git(f.work, ['reset', '-q', '--hard', f.baseSha], f.home);
  git(f.work, ['clean', '-fdq'], f.home);
  return patch;
}

function bindingFor(f: ReturnType<typeof fixture>): DeliveryBinding {
  return { repository: 'owner/repo', ticket: 42, attemptId: 'a1', baseBranch: 'main', baseSha: f.baseSha };
}

function artifactFor(binding: DeliveryBinding, patch: string, title = 'Change a file'): DeliveryArtifact {
  return { ...binding, title, patch, patchSha256: sha256(patch) };
}

/** A forge that reads the bare remote as its branch truth and keeps pull requests in memory, as the Forgejo adapter reports them. */
function fakeForge(remote: string) {
  const pulls: {
    number: number;
    state: string;
    title: string;
    head: { ref: string; sha: string };
    base: { ref: string };
  }[] = [];
  const calls = { createPull: 0, pullsByHead: 0 };
  const faults: { createPull?: 'lost' | 'refused'; branchTip?: 'throw' } = {};
  const tip = (branch: string): string | null => {
    const result = spawnSync('git', ['-C', remote, 'rev-parse', '--verify', '-q', 'refs/heads/' + branch], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: remote, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  const forge = {
    async branchTip(_repository: string, branch: string): Promise<string | null> {
      if (faults.branchTip === 'throw') throw new Error('GET /branches/' + branch + ' -> HTTP 500 token=SECRET-LEAK');
      // Forgejo answers a missing branch with HTTP 404, not null.
      const found = tip(branch);
      if (found === null) throw new Error('GET /branches/' + branch + ' -> HTTP 404');
      return found;
    },
    async pullsByHead(_repository: string, head: string) {
      calls.pullsByHead++;
      return pulls.filter((pull) => pull.head.ref === head).map((pull) => ({ ...pull, head: { ...pull.head } }));
    },
    async createPull(_repository: string, input: { head: string; base: string; title: string; body: string }) {
      calls.createPull++;
      if (faults.createPull === 'refused') {
        faults.createPull = undefined;
        throw new Error('POST /pulls -> HTTP 422');
      }
      pulls.push({
        number: pulls.length + 1,
        state: 'open',
        title: input.title,
        head: { ref: input.head, sha: tip(input.head) ?? '' },
        base: { ref: input.base },
      });
      if (faults.createPull === 'lost') {
        faults.createPull = undefined;
        throw new Error('POST /pulls -> HTTP 502');
      }
    },
  };
  return { forge, pulls, calls, faults };
}

function recordingRunner(inner: GitRunner = spawnGit) {
  const calls: { args: string[]; env: Record<string, string> }[] = [];
  const runner: GitRunner = async (options) => {
    calls.push({ args: options.args, env: options.env });
    return inner(options);
  };
  const pushes = () => calls.filter((call) => call.args.includes('push')).length;
  return { runner, calls, pushes };
}

function dryLogStub() {
  const records: { target: string; method: string; path: string; body: unknown }[] = [];
  return {
    records,
    record: (target: string, method: string, path: string, body?: unknown) =>
      records.push({ target, method, path, body }),
  };
}

function publisherFor(
  f: ReturnType<typeof fixture>,
  forge: ReturnType<typeof fakeForge>['forge'],
  extra: Partial<Parameters<typeof createDeliveryPublisher>[0]> = {},
) {
  const logs: string[] = [];
  const tmpRoot = join(f.root, 'scratch');
  mkdirSync(tmpRoot, { recursive: true });
  const deps = {
    forge,
    remote: { kind: 'local' as const, directory: f.remote },
    policy,
    dryRun: false,
    dryLog: dryLogStub(),
    logger: { error: (...args: unknown[]) => logs.push(args.map(String).join(' ')) },
    tmpRoot,
    ...extra,
  };
  return { publisher: createDeliveryPublisher(deps), logs, tmpRoot };
}

function remoteBranch(f: ReturnType<typeof fixture>, branch: string): string | null {
  const result = spawnSync('git', ['-C', f.remote, 'rev-parse', '--verify', '-q', 'refs/heads/' + branch], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: f.home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function cleanup(f: ReturnType<typeof fixture>) {
  rmSync(f.root, { recursive: true, force: true });
}

const addA = (dir: string) => {
  writeFileSync(join(dir, 'src/added.txt'), 'new\n');
};
const editA = (dir: string) => {
  writeFileSync(join(dir, 'src/a.txt'), 'one changed\n');
};

// ---- patch validation in isolation ----

test('patch validator accepts the exact diff of a modification, an addition, a deletion and a rename in scope', () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, (dir) => {
      writeFileSync(join(dir, 'src/a.txt'), 'one changed\n');
      writeFileSync(join(dir, 'src/added.txt'), 'new\n');
      git(dir, ['rm', '-q', 'src/b.txt'], f.home);
      git(dir, ['mv', 'docs/readme.md', 'src/moved.md'], f.home);
    });
    // The rename is outside docs/ only on the destination side, so it must fail the scope check on the source.
    assert.deepEqual(parseDeliveryPatch(patch, policy), { status: 'rejected', reason: 'path_out_of_scope' });
    const inScope = workerPatch(f, (dir) => {
      writeFileSync(join(dir, 'src/a.txt'), 'one changed\n');
      writeFileSync(join(dir, 'src/added.txt'), 'new\n');
      git(dir, ['rm', '-q', 'src/b.txt'], f.home);
      git(dir, ['mv', 'src/a.txt', 'src/renamed.txt'], f.home);
    });
    // A rename must be in scope on both sides: moving a file out of src/ is refused even though its source was in scope.
    const outward = workerPatch(f, (dir) => {
      git(dir, ['mv', 'src/a.txt', 'docs/a.txt'], f.home);
    });
    assert.deepEqual(parseDeliveryPatch(outward, policy), { status: 'rejected', reason: 'path_out_of_scope' });
    const result = parseDeliveryPatch(inScope, policy);
    assert.equal(result.status, 'valid');
    if (result.status !== 'valid') return;
    assert.deepEqual(
      result.entries.map((entry) => entry.status + ' ' + entry.path).sort(),
      ['A src/added.txt', 'A src/renamed.txt', 'D src/a.txt', 'D src/b.txt'].sort(),
    );
  } finally {
    cleanup(f);
  }
});

test('patch validator accepts a path with a space and an empty new file as real git writes them', () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, (dir) => {
      writeFileSync(join(dir, 'src/with space.txt'), 'x\n');
      writeFileSync(join(dir, 'src/empty.txt'), '');
    });
    const result = parseDeliveryPatch(patch, policy);
    assert.equal(result.status, 'valid');
    if (result.status === 'valid')
      assert.deepEqual(result.entries.map((entry) => entry.path).sort(), ['src/empty.txt', 'src/with space.txt']);
  } finally {
    cleanup(f);
  }
});

test('patch validator refuses paths outside the scope, parent paths, absolute paths and Git metadata', () => {
  const cases: [string, string][] = [
    ['diff --git a/../x b/../x\n--- a/../x\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n', 'path_unsafe'],
    ['diff --git a//etc/x b//etc/x\n--- a//etc/x\n+++ b//etc/x\n@@ -0,0 +1 @@\n+x\n', 'path_unsafe'],
    [
      'diff --git a/.git/config b/.git/config\n--- a/.git/config\n+++ b/.git/config\n@@ -0,0 +1 @@\n+x\n',
      'path_unsafe',
    ],
    [
      'diff --git a/src/.GIT/hooks b/src/.GIT/hooks\n--- a/src/.GIT/hooks\n+++ b/src/.GIT/hooks\n@@ -0,0 +1 @@\n+x\n',
      'path_unsafe',
    ],
    [
      'diff --git a/src/.gitattributes b/src/.gitattributes\n--- a/src/.gitattributes\n+++ b/src/.gitattributes\n@@ -0,0 +1 @@\n+x\n',
      'path_unsafe',
    ],
    [
      'diff --git a/src/.gitmodules b/src/.gitmodules\n--- a/src/.gitmodules\n+++ b/src/.gitmodules\n@@ -0,0 +1 @@\n+x\n',
      'path_unsafe',
    ],
    ['diff --git a/docs/x b/docs/x\n--- a/docs/x\n+++ b/docs/x\n@@ -0,0 +1 @@\n+x\n', 'path_out_of_scope'],
    ['diff --git a/src/x b/src/y\n--- a/src/x\n+++ b/src/y\n@@ -0,0 +1 @@\n+x\n', 'patch_header_unsupported'],
  ];
  for (const [patch, reason] of cases)
    assert.deepEqual(parseDeliveryPatch(patch, policy), { status: 'rejected', reason });
});

test('patch validator refuses symlinks, submodules, mode changes, copies, binary content and quoted paths', () => {
  const cases: [string, string][] = [
    [
      'diff --git a/src/l b/src/l\nnew file mode 120000\n--- /dev/null\n+++ b/src/l\n@@ -0,0 +1 @@\n+../../etc\n',
      'patch_mode_refused',
    ],
    ['diff --git a/src/s b/src/s\nnew file mode 160000\nindex 0000000..1111111\n', 'patch_mode_refused'],
    ['diff --git a/src/a.txt b/src/a.txt\nold mode 100644\nnew mode 100755\n', 'patch_mode_change_refused'],
    [
      'diff --git a/src/a.txt b/src/a.txt\nsimilarity index 50%\ncopy from src/a.txt\ncopy to src/c.txt\n',
      'patch_copy_refused',
    ],
    ['diff --git a/src/a.txt b/src/a.txt\nBinary files a/src/a.txt and b/src/a.txt differ\n', 'patch_binary_refused'],
    ['diff --git a/src/a.txt b/src/a.txt\nGIT binary patch\nliteral 3\n', 'patch_binary_refused'],
    [
      'diff --git "a/src/x\\ty" "b/src/x\\ty"\n--- "a/src/x\\ty"\n+++ "b/src/x\\ty"\n@@ -0,0 +1 @@\n+x\n',
      'patch_header_unsupported',
    ],
    ['diff --git a/src/x b/src/x\n--- a/src/x\n+++ b/src/y\n@@ -0,0 +1 @@\n+x\n', 'patch_header_unsupported'],
  ];
  for (const [patch, reason] of cases)
    assert.deepEqual(parseDeliveryPatch(patch, policy), { status: 'rejected', reason });
});

test('patch validator refuses oversized patches, too many files, duplicate and case-colliding paths, and a bad scope', () => {
  const one = 'diff --git a/src/x b/src/x\nnew file mode 100644\n--- /dev/null\n+++ b/src/x\n@@ -0,0 +1 @@\n+x\n';
  assert.deepEqual(parseDeliveryPatch(one, { ...policy, maxPatchBytes: 10 }), {
    status: 'rejected',
    reason: 'patch_too_large',
  });
  assert.deepEqual(parseDeliveryPatch(one + one, { ...policy, maxFiles: 1 }), {
    status: 'rejected',
    reason: 'patch_file_count',
  });
  assert.deepEqual(parseDeliveryPatch(one + one, policy), { status: 'rejected', reason: 'path_duplicate' });
  const upper = one.replace(/src\/x/g, 'src/X');
  assert.deepEqual(parseDeliveryPatch(one + upper, policy), { status: 'rejected', reason: 'path_duplicate' });
  assert.deepEqual(parseDeliveryPatch(one, { ...policy, allowedPaths: [] }), {
    status: 'rejected',
    reason: 'scope_invalid',
  });
  assert.deepEqual(parseDeliveryPatch(one, { ...policy, allowedPaths: ['../'] }), {
    status: 'rejected',
    reason: 'scope_invalid',
  });
});

// ---- publisher against a real bare remote and a fake forge ----

test('publisher pushes the exact diff once and opens one draft pull request on the base', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = bindingFor(f);
    const outcome = await publisher.publish(binding, artifactFor(binding, patch));
    assert.equal(outcome.status, 'published');
    const branch = deliveryBranch(binding);
    assert.equal(branch, 'ai/delivery-42-a1');
    const commit = remoteBranch(f, branch);
    assert.ok(commit);
    assert.equal(recording.pushes(), 1);
    assert.equal(fake.calls.createPull, 1);
    assert.equal(fake.pulls.length, 1);
    assert.equal(fake.pulls[0].head.ref, branch);
    assert.equal(fake.pulls[0].base.ref, 'main');
    assert.equal(fake.pulls[0].head.sha, commit);
    assert.ok(fake.pulls[0].title.startsWith('WIP: '));
    assert.equal(git(f.remote, ['show', commit + ':src/a.txt'], f.home), 'one changed');
    assert.equal(git(f.remote, ['rev-parse', commit + '^'], f.home), f.baseSha);
    assert.equal(git(f.remote, ['diff', '--name-status', f.baseSha, commit], f.home), 'M\tsrc/a.txt');
  } finally {
    cleanup(f);
  }
});

test('publisher sends one push and one draft when the same event arrives twice, even at the same time', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = bindingFor(f);
    const artifact = artifactFor(binding, patch);
    const [first, second] = await Promise.all([
      publisher.publish(binding, artifact),
      publisher.publish(binding, artifact),
    ]);
    const again = await publisher.publish(binding, artifact);
    assert.deepEqual([first.status, second.status, again.status].sort(), [
      'already_published',
      'already_published',
      'published',
    ]);
    assert.equal(recording.pushes(), 1);
    assert.equal(fake.calls.createPull, 1);
    assert.equal(fake.pulls.length, 1);
  } finally {
    cleanup(f);
  }
});

test('publisher holds a stale base before any write, and holds when the base moves before the push', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const binding = bindingFor(f);
    const artifact = artifactFor(binding, patch);
    // The base moved on the remote after the worker started.
    writeFileSync(join(f.work, 'src/other.txt'), 'later\n');
    git(f.work, ['add', '-A'], f.home);
    git(f.work, ['commit', '-q', '-m', 'later'], f.home);
    git(f.work, ['push', '-q', f.remote, 'main'], f.home);
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    assert.deepEqual(await publisher.publish(binding, artifact), { status: 'held', reason: 'base_stale' });
    assert.equal(recording.pushes(), 0);
    assert.equal(fake.calls.createPull, 0);
    assert.equal(remoteBranch(f, deliveryBranch(binding)), null);
  } finally {
    cleanup(f);
  }

  const g = fixture();
  try {
    const patch = workerPatch(g, editA);
    const binding = bindingFor(g);
    const fake = fakeForge(g.remote);
    // The base moves after the first read and before the re-read that precedes the push.
    let baseReads = 0;
    const moving = {
      ...fake.forge,
      async branchTip(repository: string, branch: string) {
        if (branch === 'main' && ++baseReads === 2) {
          writeFileSync(join(g.work, 'src/late.txt'), 'late\n');
          git(g.work, ['add', '-A'], g.home);
          git(g.work, ['commit', '-q', '-m', 'late'], g.home);
          git(g.work, ['push', '-q', g.remote, 'main'], g.home);
        }
        return fake.forge.branchTip(repository, branch);
      },
    };
    const { publisher } = publisherFor(g, moving);
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, patch)), {
      status: 'held',
      reason: 'base_stale',
    });
    assert.equal(remoteBranch(g, deliveryBranch(binding)), null);
    assert.equal(fake.calls.createPull, 0);
  } finally {
    cleanup(g);
  }
});

test('publisher refuses out-of-scope, unsafe and digest-mismatched artifacts without any write', async () => {
  const f = fixture();
  try {
    const binding = bindingFor(f);
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const unsafe = 'diff --git a/../x b/../x\n--- a/../x\n+++ b/../x\n@@ -0,0 +1 @@\n+x\n';
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, unsafe)), {
      status: 'rejected',
      reason: 'path_unsafe',
    });
    const outside =
      'diff --git a/docs/x b/docs/x\nnew file mode 100644\n--- /dev/null\n+++ b/docs/x\n@@ -0,0 +1 @@\n+x\n';
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, outside)), {
      status: 'rejected',
      reason: 'path_out_of_scope',
    });
    const patch = workerPatch(f, editA);
    assert.deepEqual(
      await publisher.publish(binding, { ...artifactFor(binding, patch), patchSha256: 'f'.repeat(64) }),
      { status: 'rejected', reason: 'patch_digest_mismatch' },
    );
    assert.deepEqual(await publisher.publish({ ...binding, ticket: 43 }, artifactFor(binding, patch)), {
      status: 'rejected',
      reason: 'artifact_identity_mismatch',
    });
    assert.equal(recording.pushes(), 0);
    assert.equal(fake.calls.createPull, 0);
  } finally {
    cleanup(f);
  }
});

test('publisher refuses a title that refers to another ticket, links somewhere or mentions a person', async () => {
  const f = fixture();
  try {
    const binding = bindingFor(f);
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const patch = workerPatch(f, editA);
    for (const title of [
      'Fix the parser, closes #12',
      'Closes other/repo#12',
      'Follow up on !12',
      'Fixes https://forge.test/o/r/issues/12',
      'Ask @someone to look',
      'Two\nlines',
      '',
    ])
      assert.deepEqual(
        await publisher.publish(binding, artifactFor(binding, patch, title)),
        { status: 'rejected', reason: 'title_invalid' },
        title,
      );
    assert.equal(recording.pushes(), 0);
    assert.equal(fake.calls.createPull, 0);
    const plain = artifactFor(binding, patch, 'Fix C# parsing: hold on a stale base!');
    assert.equal((await publisher.publish(binding, plain)).status, 'published');
  } finally {
    cleanup(f);
  }
});

test('malicious attributes, filters and hook files in the patch or the base are never executed', async () => {
  const f = fixture();
  try {
    const marker = join(f.root, 'EXECUTED');
    // The base carries attributes that ask for a filter and an end-of-line conversion. No driver is configured anywhere.
    writeFileSync(join(f.work, '.gitattributes'), 'src/*.txt filter=evil diff=evil merge=evil eol=crlf\n');
    // A user configuration that would run the filter if it were read. The publisher must not read it.
    writeFileSync(
      join(f.home, '.gitconfig'),
      '[filter "evil"]\n\tclean = touch ' +
        marker +
        '\n\tsmudge = touch ' +
        marker +
        '\n[core]\n\thooksPath = ' +
        f.root +
        '\n',
    );
    git(f.work, ['add', '-A'], f.home);
    git(f.work, ['commit', '-q', '-m', 'attributes'], f.home);
    git(f.work, ['push', '-q', f.remote, 'main'], f.home);
    const base = git(f.work, ['rev-parse', 'HEAD'], f.home);
    const patch = workerPatch({ ...f, baseSha: base }, (dir) => {
      writeFileSync(join(dir, 'src/a.txt'), 'exact\n');
      writeFileSync(join(dir, 'src/evil.sh'), '#!/bin/sh\ntouch ' + marker + '\n');
      mkdirSync(join(dir, 'src/hooks'));
      writeFileSync(join(dir, 'src/hooks/pre-push'), '#!/bin/sh\ntouch ' + marker + '\n');
    });
    const fake = fakeForge(f.remote);
    const { publisher } = publisherFor(f, fake.forge);
    const binding = { ...bindingFor(f), baseSha: base };
    const outcome = await publisher.publish(binding, artifactFor(binding, patch));
    assert.equal(outcome.status, 'published');
    assert.equal(existsSync(marker), false);
    const commit = remoteBranch(f, deliveryBranch(binding));
    assert.ok(commit);
    // Bytes are stored as the patch wrote them: no end-of-line conversion from the attribute.
    assert.equal(git(f.remote, ['show', commit + ':src/a.txt'], f.home), 'exact');
  } finally {
    cleanup(f);
  }
});

test('lost push response is reconciled from the remote: the branch is not pushed again', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    // The push lands on the remote, but the process reports a failure.
    const recording = recordingRunner(async (options) => {
      const result = await spawnGit(options);
      return options.args.includes('push') ? { ok: false, stdout: '' } : result;
    });
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = bindingFor(f);
    const outcome = await publisher.publish(binding, artifactFor(binding, patch));
    assert.equal(outcome.status, 'published');
    assert.equal(recording.pushes(), 1);
    assert.equal(fake.calls.createPull, 1);
  } finally {
    cleanup(f);
  }
});

test('a push that did not land is held as push_failed, and the retry pushes once without a new model run', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    let failNext = true;
    const recording = recordingRunner(async (options) => {
      if (options.args.includes('push') && failNext) {
        failNext = false;
        return { ok: false, stdout: '' };
      }
      return spawnGit(options);
    });
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = bindingFor(f);
    const artifact = artifactFor(binding, patch);
    assert.deepEqual(await publisher.publish(binding, artifact), { status: 'held', reason: 'push_failed' });
    assert.equal(fake.calls.createPull, 0);
    assert.equal(await publisher.publish(binding, artifact).then((o) => o.status), 'published');
    assert.equal(recording.pushes(), 2);
    assert.equal(fake.calls.createPull, 1);
  } finally {
    cleanup(f);
  }
});

test('concurrent branch appearance with other content holds, and the remote branch is never overwritten', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const binding = bindingFor(f);
    const branch = deliveryBranch(binding);
    const fake = fakeForge(f.remote);
    // Somebody else creates the branch with other content between the check and the push.
    let raced = false;
    const racing: GitRunner = async (options) => {
      if (options.args.includes('push') && !raced) {
        raced = true;
        const other = git(
          f.work,
          ['commit-tree', git(f.work, ['rev-parse', f.baseSha + '^{tree}'], f.home), '-p', f.baseSha, '-m', 'other'],
          f.home,
        );
        git(f.work, ['push', '-q', f.remote, other + ':refs/heads/' + branch], f.home);
        (globalThis as { otherCommit?: string }).otherCommit = other;
      }
      return spawnGit(options);
    };
    const { publisher } = publisherFor(f, fake.forge, { git: racing });
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, patch)), {
      status: 'held',
      reason: 'branch_exists_other_content',
    });
    assert.equal(remoteBranch(f, branch), (globalThis as { otherCommit?: string }).otherCommit);
    assert.equal(fake.calls.createPull, 0);
  } finally {
    cleanup(f);
  }

  const g = fixture();
  try {
    const patch = workerPatch(g, editA);
    const binding = bindingFor(g);
    const branch = deliveryBranch(binding);
    const other = git(
      g.work,
      ['commit-tree', git(g.work, ['rev-parse', g.baseSha + '^{tree}'], g.home), '-p', g.baseSha, '-m', 'pre'],
      g.home,
    );
    git(g.work, ['push', '-q', g.remote, other + ':refs/heads/' + branch], g.home);
    const fake = fakeForge(g.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(g, fake.forge, { git: recording.runner });
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, patch)), {
      status: 'held',
      reason: 'branch_exists_other_content',
    });
    assert.equal(recording.pushes(), 0);
    assert.equal(remoteBranch(g, branch), other);
  } finally {
    cleanup(g);
  }
});

test('lost pull request response is reconciled: the create is read back and not sent twice', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    fake.faults.createPull = 'lost';
    const { publisher } = publisherFor(f, fake.forge);
    const binding = bindingFor(f);
    const artifact = artifactFor(binding, patch);
    assert.equal((await publisher.publish(binding, artifact)).status, 'published');
    assert.equal(fake.calls.createPull, 1);
    assert.equal(fake.pulls.length, 1);
    assert.equal((await publisher.publish(binding, artifact)).status, 'already_published');
    assert.equal(fake.calls.createPull, 1);
  } finally {
    cleanup(f);
  }
});

test('a pull request create that landed nowhere is held, and the retry creates it without a second push', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    fake.faults.createPull = 'refused';
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = bindingFor(f);
    const artifact = artifactFor(binding, patch);
    assert.deepEqual(await publisher.publish(binding, artifact), { status: 'held', reason: 'pull_unverified' });
    assert.equal((await publisher.publish(binding, artifact)).status, 'published');
    assert.equal(recording.pushes(), 1);
    assert.equal(fake.calls.createPull, 2);
    assert.equal(fake.pulls.length, 1);
  } finally {
    cleanup(f);
  }
});

test('dry run reads, builds the commit and logs its writes, and writes nothing to the remote or the forge', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const dryLog = dryLogStub();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner, dryRun: true, dryLog });
    const binding = bindingFor(f);
    const outcome = await publisher.publish(binding, artifactFor(binding, patch));
    assert.equal(outcome.status, 'dry_run');
    assert.equal(remoteBranch(f, deliveryBranch(binding)), null);
    assert.equal(recording.pushes(), 0);
    assert.equal(fake.calls.createPull, 0);
    assert.deepEqual(
      dryLog.records.map((record) => record.method + ' ' + record.path),
      ['PUSH refs/heads/ai/delivery-42-a1', 'POST /pulls'],
    );
  } finally {
    cleanup(f);
  }
});

test('the publish token is only in the environment of git, and never in argv, results or logs', async () => {
  const f = fixture();
  try {
    const secret = 'SECRET-TOKEN-1234567890';
    const patch = workerPatch(f, editA);
    const recording = recordingRunner();
    const fake = fakeForge(f.remote);
    fake.faults.branchTip = 'throw';
    const logs: string[] = [];
    const logged = createDeliveryPublisher({
      forge: fake.forge,
      remote: { kind: 'https', origin: 'https://127.0.0.1:9', repository: 'owner/repo', token: secret },
      policy,
      dryRun: false,
      dryLog: dryLogStub(),
      logger: { error: (...args: unknown[]) => logs.push(args.map(String).join(' ')) },
      git: recording.runner,
      tmpRoot: f.root,
    });
    const binding = bindingFor(f);
    const outcome = await logged.publish(binding, artifactFor(binding, patch));
    assert.equal(outcome.status, 'held');
    assert.equal(JSON.stringify(outcome).includes(secret), false);
    assert.equal(logs.join('\n').includes(secret), false);
    assert.ok(recording.calls.length > 0);
    for (const call of recording.calls) {
      assert.equal(call.args.join(' ').includes(secret), false);
      assert.equal(
        Object.values(call.env).some((value) => value.includes(secret)),
        true,
      );
    }
    // A forge failure that names the token is reduced to a reason, with nothing from the message.
    const fakeWithSecret = fakeForge(f.remote);
    fakeWithSecret.faults.branchTip = 'throw';
    const quiet = publisherFor(f, fakeWithSecret.forge);
    const held = await quiet.publisher.publish(binding, artifactFor(binding, patch));
    assert.deepEqual(held, { status: 'held', reason: 'forge_unavailable' });
    assert.equal(quiet.logs.join('\n').includes('SECRET-LEAK'), false);
  } finally {
    cleanup(f);
  }
});

test('cleanup leaves no temporary repository behind on a rejected patch or a failed forge read', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const binding = bindingFor(f);
    const stale =
      'diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1 +1 @@\n-nothing like it\n+x\n';
    const fake = fakeForge(f.remote);
    const { publisher, tmpRoot } = publisherFor(f, fake.forge);
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, stale)), {
      status: 'rejected',
      reason: 'patch_does_not_apply',
    });
    assert.deepEqual(readdirSync(tmpRoot), []);
    fake.faults.branchTip = 'throw';
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, patch)), {
      status: 'held',
      reason: 'forge_unavailable',
    });
    assert.deepEqual(readdirSync(tmpRoot), []);
  } finally {
    cleanup(f);
  }
});

test('every git call runs with the hardened configuration and without the user or system configuration', async () => {
  const f = fixture();
  try {
    const patch = workerPatch(f, editA);
    const recording = recordingRunner();
    const fake = fakeForge(f.remote);
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = bindingFor(f);
    assert.equal((await publisher.publish(binding, artifactFor(binding, patch))).status, 'published');
    assert.ok(recording.calls.length > 3);
    for (const call of recording.calls) {
      for (const setting of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.attributesFile=/dev/null']) {
        assert.ok(call.args.includes(setting), 'missing ' + setting + ' in ' + call.args.join(' '));
      }
      assert.equal(call.env.GIT_CONFIG_GLOBAL, '/dev/null');
      assert.equal(call.env.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(call.env.GIT_ALLOW_PROTOCOL, 'file');
      assert.equal(call.env.HOME.startsWith(f.root), true);
      assert.equal(call.env.HOME.startsWith(f.home), false);
    }
  } finally {
    cleanup(f);
  }
});

test('a text patch cannot retarget a symlink that the base already has', async () => {
  const f = fixture();
  try {
    symlinkIn(f, 'src/link', 'a.txt');
    const base = git(f.work, ['rev-parse', 'HEAD'], f.home);
    const g = { ...f, baseSha: base };
    // The hunk looks like a text change, so the parser accepts it. The applied result keeps the symlink mode and is refused.
    const patch = workerPatch(g, (dir) => {
      rmSync(join(dir, 'src/link'));
      symlinkSync('b.txt', join(dir, 'src/link'));
    });
    const fake = fakeForge(f.remote);
    const recording = recordingRunner();
    const { publisher } = publisherFor(f, fake.forge, { git: recording.runner });
    const binding = { ...bindingFor(f), baseSha: base };
    assert.deepEqual(await publisher.publish(binding, artifactFor(binding, patch)), {
      status: 'rejected',
      reason: 'patch_diff_mismatch',
    });
    assert.equal(recording.pushes(), 0);
  } finally {
    cleanup(f);
  }
});

function symlinkIn(f: ReturnType<typeof fixture>, path: string, target: string) {
  symlinkSync(target, join(f.work, path));
  git(f.work, ['add', '-A'], f.home);
  git(f.work, ['commit', '-q', '-m', 'link'], f.home);
  git(f.work, ['push', '-q', f.remote, 'main'], f.home);
}
