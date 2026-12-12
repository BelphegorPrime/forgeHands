import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { proposeHotfixForwardPort } from './hotfix-forward-pr.ts';

type Writer = Parameters<typeof proposeHotfixForwardPort>[0]['writer'];
const sha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const maxPatchBytes = 1024 * 1024;

function git(cwd: string, args: string[], input?: string) {
  return spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'push.followTags=false', ...args], {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: maxPatchBytes,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    env: {
      PATH: '/usr/bin:/bin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_AUTHOR_NAME: 'ForgeHands',
      GIT_AUTHOR_EMAIL: 'forgehands@example.invalid',
      GIT_COMMITTER_NAME: 'ForgeHands',
      GIT_COMMITTER_EMAIL: 'forgehands@example.invalid',
    },
  });
}

function read(directory: string, args: string[], input?: string): string {
  const result = git(directory, args, input);
  if (result.status !== 0) throw new Error('forward-port git operation failed');
  return result.stdout.trim();
}

/** File-only adapter for an explicitly bound Git remote. PR calls and live activation stay outside this adapter. */
export function createLocalHotfixForwardGit(binding: {
  repository: string;
  remoteDirectory: string;
}): Pick<Writer, 'defaultTip' | 'ensureBranch'> {
  const { repository, remoteDirectory } = binding;
  if (!isAbsolute(remoteDirectory) || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository))
    throw new Error('invalid forward-port remote binding');

  function checkRepository(requested: string) {
    if (requested !== repository) throw new Error('forward-port repository mismatch');
  }

  function destinationRef(branch: string) {
    const ref = 'refs/heads/' + branch;
    if (
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch) ||
      branch.startsWith('release/') ||
      branch.startsWith('ai/') ||
      git(tmpdir(), ['check-ref-format', ref]).status !== 0
    )
      throw new Error('invalid forward-port destination');
    return ref;
  }

  function remoteTip(directory: string, ref: string): string | null {
    const result = git(directory, ['ls-remote', '--exit-code', '--refs', '--', remoteDirectory, ref]);
    if (result.status === 2) return null;
    const [oid, actual, extra] = result.stdout?.trim().split(/\t|\n/) ?? [];
    if (result.status !== 0 || !oid || !sha(oid) || actual !== ref || extra !== undefined)
      throw new Error('forward-port remote ref unverified');
    return oid;
  }

  return {
    async defaultTip(requested, branch) {
      checkRepository(requested);
      const tip = remoteTip(tmpdir(), destinationRef(branch));
      if (!tip) throw new Error('forward-port destination missing');
      return tip;
    },

    async ensureBranch(requested, plan, allowCreate) {
      checkRepository(requested);
      const destination = destinationRef(plan.destination);
      if (
        !/^ai\/forward-[1-9]\d{0,15}$/.test(plan.branch) ||
        !sha(plan.destinationSha) ||
        !sha(plan.sourceSha) ||
        !plan.patch ||
        Buffer.byteLength(plan.patch) > maxPatchBytes
      )
        throw new Error('invalid forward-port branch plan');

      const ref = 'refs/heads/' + plan.branch;
      const work = mkdtempSync(join(tmpdir(), 'forgehands-forward-git-'));
      try {
        read(work, ['init', '-q', '--initial-branch=forgehands-unused']);
        function checkDestination() {
          if (remoteTip(work, destination) !== plan.destinationSha) throw new Error('forward-port destination changed');
        }

        checkDestination();
        const observed = remoteTip(work, ref);
        if (!observed && !allowCreate) throw new Error('forward-port branch missing on replay');
        read(work, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--', remoteDirectory, plan.destinationSha]);
        // Compute the expected complete tree on the pinned base, including binary data and file modes.
        read(work, ['read-tree', plan.destinationSha + '^{tree}']);
        read(work, ['apply', '--cached', '--binary', '--', '-'], plan.patch);
        const expectedTree = read(work, ['write-tree']);
        if (expectedTree === read(work, ['rev-parse', plan.destinationSha + '^{tree}']))
          throw new Error('empty forward-port patch');

        function prove(head: string) {
          read(work, ['fetch', '-q', '--no-tags', '--no-recurse-submodules', '--', remoteDirectory, head]);
          const commit = read(work, ['show', '-s', '--format=%H%n%P%n%T', head]);
          if (commit !== [head, plan.destinationSha, expectedTree].join('\n'))
            throw new Error('forward-port branch content unverified');
          if (remoteTip(work, ref) !== head) throw new Error('forward-port branch changed');
          checkDestination();
          return head;
        }

        if (observed) return prove(observed);

        const candidate = read(work, [
          'commit-tree',
          expectedTree,
          '-p',
          plan.destinationSha,
          '-m',
          'Forward-port hotfix ' + plan.sourceSha,
        ]);
        if (!sha(candidate)) throw new Error('forward-port candidate unverified');
        checkDestination();
        // An empty lease is a compare-and-create, not a permission to overwrite a competing branch.
        // Reconcile exactly once after either an acknowledged or an ambiguous push.
        git(work, [
          'push',
          '--porcelain',
          '--force-with-lease=' + ref + ':',
          '--',
          remoteDirectory,
          candidate + ':' + ref,
        ]);
        const actual = remoteTip(work, ref);
        if (!actual) throw new Error('forward-port branch not created');
        return prove(actual);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
  };
}
