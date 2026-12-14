import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { DeploymentDraftForge } from '../src/release/deployment-draft.ts';

const primary = 'https://git.szb.marcel.codes';
const maximum = 512 * 1024;
const sha = (value: string) => /^[a-f0-9]{40}$/.test(value) && /[a-f1-9]/.test(value);
const deploymentBranch = /^deploy\/release\/v\d{1,9}\.\d{1,9}\.\d{1,9}(?:-rc\.[1-9]\d{0,8})?$/;

function need(condition: unknown): asserts condition {
  if (!condition) throw new Error('deployment_git_evidence_unavailable');
}
function safeFile(path: string) {
  return (
    Buffer.byteLength(path) <= 512 &&
    /\.ya?ml$/.test(path) &&
    path.split('/').every((part) => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(part))
  );
}

/** Uses a fresh object store/index; never checks out files or runs repository hooks. */
export function gitDeploymentDraft(input: {
  repository: string;
  base: string;
  token?: string;
  testLocalRemote?: string;
  npmTarget?: { branch: string; path: string };
}): Pick<DeploymentDraftForge, 'repository' | 'readFile' | 'inspectBranch' | 'createBranch'> & { close(): void } {
  const { repository, base, token, testLocalRemote, npmTarget } = input;
  const npmPath = npmTarget?.path;
  const npmBranch = npmTarget?.branch;
  if (npmTarget) {
    need(
      npmPath &&
        npmBranch &&
        /^deploy\/npm\/[a-f0-9]{64}$/.test(npmBranch) &&
        Buffer.byteLength(npmPath) <= 512 &&
        /(?:^|\/)(?:\.env(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_.-]+\.env)$/.test(npmPath) &&
        npmPath.split('/').every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..'),
    );
  }
  const allowsFile = (path: string) => (npmTarget ? path === npmPath : safeFile(path));
  const allowsBranch = (branch: string) => (npmTarget ? branch === npmBranch : deploymentBranch.test(branch));
  need(
    /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) &&
      repository !== 'marcel/forgehands' &&
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(base) &&
      !base.includes('..') &&
      !base.endsWith('.') &&
      !base.endsWith('.lock') &&
      (testLocalRemote
        ? isAbsolute(testLocalRemote) && !token
        : typeof token === 'string' && /^[\x21-\x7e]+$/.test(token)),
  );
  const directory = mkdtempSync(join(tmpdir(), 'fh-deployment-git-'));
  const remote = testLocalRemote ?? primary + '/' + repository + '.git';
  const baseRef = 'refs/heads/' + base;
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    XDG_CONFIG_HOME: directory,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: testLocalRemote ? 'file' : 'https',
    GIT_INDEX_FILE: join(directory, 'deployment-index'),
    LC_ALL: 'C',
    ...(token
      ? {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.' + remote + '.extraHeader',
          GIT_CONFIG_VALUE_0: 'Authorization: token ' + token,
        }
      : {}),
  };
  const git = (args: string[], body?: string) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'http.followRedirects=false', ...args], {
      cwd: directory,
      env,
      input: body,
      timeout: 15_000,
      maxBuffer: 2 * maximum,
      killSignal: 'SIGKILL',
    });
    need(result.status === 0);
    return result.stdout;
  };
  const text = (args: string[], body?: string) => git(args, body).toString('utf8').trim();
  const close = () => rmSync(directory, { recursive: true, force: true });
  try {
    git(['init', '--bare', '--quiet']);
  } catch (error) {
    close();
    throw error;
  }

  const readRef = (ref: string) => {
    const result = text(['ls-remote', '--refs', remote, ref]);
    if (result === '') return null;
    const [oid, name, extra] = result.split('\t');
    need(sha(oid) && name === ref && extra === undefined);
    return oid;
  };
  const fetchRef = (ref: string, expected: string) => {
    if (readRef(ref) !== expected) throw new Error('deployment_git_ref_moved');
    git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', remote, ref]);
    need(text(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']) === expected && readRef(ref) === expected);
  };
  const regularFileAt = (oid: string, path: string) => {
    need(sha(oid) && allowsFile(path));
    const tree = git(['ls-tree', '-z', oid, '--', path]).toString('utf8');
    const blob = /^100644 blob ([a-f0-9]{40})\t([^\0]+)\0$/.exec(tree);
    need(blob && blob[2] === path);
    const data = git(['cat-file', 'blob', blob[1]]);
    need(data.length <= maximum);
    return { mode: '100644', content: new TextDecoder('utf-8', { fatal: true }).decode(data) };
  };

  return {
    repository,
    close,
    async readFile(oid, path) {
      need(sha(oid) && allowsFile(path));
      fetchRef(baseRef, oid);
      return regularFileAt(oid, path);
    },
    async inspectBranch(branch) {
      need(allowsBranch(branch));
      const ref = 'refs/heads/' + branch;
      const oid = readRef(ref);
      if (!oid) return null;
      fetchRef(ref, oid);
      const parents = text(['rev-list', '--parents', '-n', '1', oid]).split(' ');
      need(parents.length === 2 && parents[0] === oid && sha(parents[1]));
      const parent = parents[1];
      const rows = git(['diff-tree', '--no-commit-id', '--no-renames', '--name-only', '-r', '-z', parent, oid])
        .toString('utf8')
        .split('\0');
      need(rows.length === 2 && rows[1] === '' && allowsFile(rows[0]));
      return { sha: oid, parent, changes: [{ path: rows[0], ...regularFileAt(oid, rows[0]) }] };
    },
    async createBranch(branch, parent, path, content) {
      need(allowsBranch(branch) && sha(parent) && allowsFile(path) && Buffer.byteLength(content) <= maximum);
      const ref = 'refs/heads/' + branch;
      fetchRef(baseRef, parent);
      const previous = regularFileAt(parent, path);
      need(previous.content !== content && readRef(ref) === null);
      const blob = text(['hash-object', '-w', '--stdin'], content);
      need(sha(blob));
      git(['read-tree', parent]);
      git(['update-index', '--cacheinfo', '100644,' + blob + ',' + path]);
      const tree = text(['write-tree']);
      need(sha(tree));
      const candidate = text([
        '-c',
        'user.name=ForgeHands Deployment Draft',
        '-c',
        'user.email=forgehands-deployment@example.invalid',
        'commit-tree',
        tree,
        '-p',
        parent,
        '-m',
        'chore: propose verified deployment pin',
      ]);
      need(sha(candidate) && readRef(baseRef) === parent);
      // The empty expectation prevents an existing ref from ever being overwritten.
      git(['push', '--porcelain', '--force-with-lease=' + ref + ':', remote, candidate + ':' + ref]);
      need(readRef(ref) === candidate);
    },
  };
}
