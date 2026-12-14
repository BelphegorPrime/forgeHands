import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { proposeHotfixForwardPort } from './forward-pr.ts';

type Writer = Parameters<typeof proposeHotfixForwardPort>[0]['writer'];
const sha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const maxPatchBytes = 1024 * 1024;

type GitEndpoint = { kind: 'local'; url: string } | { kind: 'forgejo'; url: string; token: string };

const validRepo = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const validToken = /^[\x21-\x7e]{1,512}$/;

function git(endpoint: GitEndpoint, cwd: string, args: string[], input?: string) {
  return spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'push.followTags=false',
      '-c',
      'http.followRedirects=false',
      '-c',
      'credential.helper=',
      ...args,
    ],
    {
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
        GIT_ALLOW_PROTOCOL: endpoint.kind === 'local' ? 'file' : 'https',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'ForgeHands',
        GIT_AUTHOR_EMAIL: 'forgehands@example.invalid',
        GIT_COMMITTER_NAME: 'ForgeHands',
        GIT_COMMITTER_EMAIL: 'forgehands@example.invalid',
        ...(endpoint.kind === 'forgejo'
          ? {
              GIT_CONFIG_COUNT: '1',
              GIT_CONFIG_KEY_0: 'http.' + endpoint.url + '.extraHeader',
              GIT_CONFIG_VALUE_0: 'Authorization: token ' + endpoint.token,
            }
          : {}),
      },
    },
  );
}

/** File-only adapter for isolated integration and development. */
export function createLocalHotfixForwardGit(binding: {
  repository: string;
  remoteDirectory: string;
}): Pick<Writer, 'defaultTip' | 'ensureBranch'> {
  if (!isAbsolute(binding.remoteDirectory) || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(binding.repository))
    throw new Error('invalid forward-port remote binding');
  return createForwardGit(binding.repository, { kind: 'local', url: binding.remoteDirectory });
}

/** Protected forward-port process only; no worker, stage or tag credentials. */
export function createForgejoHotfixForwardGit(binding: {
  /** The forge instance the repository lives on: an https origin with no path, query or credentials. */
  origin: string;
  repository: string;
  token: string;
  testLocalRemote?: string;
}): Pick<Writer, 'defaultTip' | 'ensureBranch'> {
  const origin = URL.parse(binding.origin);
  if (
    origin?.protocol !== 'https:' ||
    origin.pathname !== '/' ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !validRepo.test(binding.repository) ||
    !validToken.test(binding.token) ||
    (binding.testLocalRemote !== undefined && !isAbsolute(binding.testLocalRemote))
  )
    throw new Error('invalid Forgejo forward-port binding');
  const endpoint: GitEndpoint =
    binding.testLocalRemote === undefined
      ? { kind: 'forgejo', url: origin.origin + '/' + binding.repository + '.git', token: binding.token }
      : { kind: 'local', url: binding.testLocalRemote };
  return createForwardGit(binding.repository, endpoint, 'master');
}

function createForwardGit(
  repository: string,
  endpoint: GitEndpoint,
  fixedDestination?: string,
): Pick<Writer, 'defaultTip' | 'ensureBranch'> {
  const invoke = (cwd: string, args: string[], input?: string) => git(endpoint, cwd, args, input);
  const remoteDirectory = endpoint.url;
  function read(directory: string, args: string[], input?: string): string {
    const result = invoke(directory, args, input);
    if (result.status !== 0) throw new Error('forward-port git operation failed');
    return result.stdout.trim();
  }

  function checkRepository(requested: string) {
    if (requested !== repository) throw new Error('forward-port repository mismatch');
  }

  function destinationRef(branch: string) {
    const ref = 'refs/heads/' + branch;
    if (
      (fixedDestination !== undefined && branch !== fixedDestination) ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(branch) ||
      branch.startsWith('release/') ||
      branch.startsWith('ai/') ||
      invoke(tmpdir(), ['check-ref-format', ref]).status !== 0
    )
      throw new Error('invalid forward-port destination');
    return ref;
  }

  function remoteTip(directory: string, ref: string): string | null {
    const result = invoke(directory, ['ls-remote', '--exit-code', '--refs', '--', remoteDirectory, ref]);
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
        invoke(work, [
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
