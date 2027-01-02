// Git calls of the delivery publisher. Every call runs with the hardened configuration below, so no repository content can run code.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export interface GitRunOptions {
  cwd: string;
  args: string[];
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
}

/** Runs one git process. The default spawns `git`; tests wrap it to inspect argv and environment or to lose a response. */
export type GitRunner = (options: GitRunOptions) => Promise<{ ok: boolean; stdout: string }>;

/** Output bound for one git process. Larger output is a failure, not a truncated answer. */
export const maxGitOutputBytes = 1024 * 1024;
export const networkTimeoutMs = 60_000;
export const localTimeoutMs = 15_000;

export const spawnGit: GitRunner = (options) =>
  new Promise((resolve) => {
    const child = spawn('git', options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      timeout: options.timeoutMs,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let overflow = false;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (part: string) => {
      if (overflow) return;
      stdout += part;
      if (Buffer.byteLength(stdout) > maxGitOutputBytes) {
        overflow = true;
        child.kill('SIGKILL');
      }
    });
    // A child that exits before reading its input reports EPIPE here; the exit status already says what happened.
    child.stdin?.on('error', () => undefined);
    child.on('error', () => resolve({ ok: false, stdout: '' }));
    child.on('close', (code) => resolve({ ok: code === 0 && !overflow, stdout: overflow ? '' : stdout }));
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
  });

/** Where the publisher reads and writes the repository. A token is only ever an environment value, never argv. */
export type DeliveryRemote =
  { kind: 'local'; directory: string } | { kind: 'https'; origin: string; repository: string; token: string };

export interface GitContext {
  /** The temporary repository. Created fresh for each publish and removed when it ends. */
  repo: string;
  /** An empty home directory, so no user file is read as configuration. */
  home: string;
  run: GitRunner;
  remoteUrl: string;
  protocol: 'file' | 'https';
  token?: string;
}

// Author and committer of the delivery commits: the service itself, never the worker.
const identity = { name: 'ForgeHands Delivery', email: 'delivery@forgehands.invalid' };

// Repository content must not change how git behaves: hooks, fsmonitor, attribute filters and external diff are switched off
// here, and the environment below drops the system, global and user configuration.
const hardening = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'core.quotePath=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'push.followTags=false',
  '-c',
  'http.followRedirects=false',
  '-c',
  'credential.helper=',
];

export function remoteContext(remote: DeliveryRemote): Pick<GitContext, 'remoteUrl' | 'protocol' | 'token'> {
  if (remote.kind === 'local') return { remoteUrl: pathToFileURL(remote.directory).href, protocol: 'file' };
  return {
    remoteUrl: new URL('/' + remote.repository + '.git', remote.origin).href,
    protocol: 'https',
    token: remote.token,
  };
}

export async function git(
  ctx: GitContext,
  args: string[],
  options: { stdin?: string; index?: string; network?: boolean } = {},
): Promise<string | null> {
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    HOME: ctx.home,
    XDG_CONFIG_HOME: ctx.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: ctx.protocol,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
    ...(options.index === undefined ? {} : { GIT_INDEX_FILE: options.index }),
    // The token travels as a header configuration value in the environment, so it is not in argv or in a URL.
    ...(ctx.token === undefined
      ? {}
      : {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.' + ctx.remoteUrl + '.extraHeader',
          GIT_CONFIG_VALUE_0: 'Authorization: token ' + ctx.token,
        }),
  };
  const result = await ctx.run({
    cwd: ctx.repo,
    args: [...hardening, ...args],
    env,
    stdin: options.stdin,
    timeoutMs: options.network ? networkTimeoutMs : localTimeoutMs,
  });
  return result.ok ? result.stdout : null;
}

export async function initRepository(ctx: GitContext): Promise<boolean> {
  // An empty template: no hook or info file from a template directory can appear in the repository.
  return (await git(ctx, ['init', '--quiet', '--template=', '.'])) !== null;
}

/** Fetches one commit by its full id, with no history beyond it. Returns false when the remote does not have it. */
export async function fetchCommit(ctx: GitContext, sha: string): Promise<boolean> {
  const fetched = await git(
    ctx,
    ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', ctx.remoteUrl, sha],
    { network: true },
  );
  if (fetched === null) return false;
  return (await git(ctx, ['cat-file', '-t', sha]))?.trim() === 'commit';
}

/** The tree and parents of a commit that is present in the repository, or null. */
export async function readCommit(ctx: GitContext, sha: string): Promise<{ tree: string; parents: string[] } | null> {
  const text = await git(ctx, ['cat-file', '-p', sha]);
  if (text === null) return null;
  const header = text.split('\n\n')[0].split('\n');
  const tree = header.find((line) => line.startsWith('tree '))?.slice(5);
  const parents = header.filter((line) => line.startsWith('parent ')).map((line) => line.slice(7));
  return tree && /^[0-9a-f]{40}$/.test(tree) ? { tree, parents } : null;
}

/**
 * Builds the tree that the patch makes of the base tree, in a private index. Nothing is checked out, so no smudge or
 * clean filter runs, and the working tree of the temporary repository stays empty.
 */
export async function applyToTree(
  ctx: GitContext,
  baseSha: string,
  patch: string,
  index: string,
): Promise<string | null> {
  if ((await git(ctx, ['read-tree', baseSha + '^{tree}'], { index })) === null) return null;
  if ((await git(ctx, ['apply', '--cached', '--', '-'], { stdin: patch, index })) === null) return null;
  const tree = (await git(ctx, ['write-tree'], { index }))?.trim() ?? '';
  return /^[0-9a-f]{40}$/.test(tree) ? tree : null;
}

export interface RawChange {
  oldMode: string;
  newMode: string;
  status: string;
}

/** Every path that differs between two trees, with its modes. Renames are not detected, so a move is a deletion and an addition. */
export async function rawChanges(
  ctx: GitContext,
  baseTree: string,
  tree: string,
): Promise<Map<string, RawChange> | null> {
  const text = await git(ctx, ['diff-tree', '-r', '-z', '--no-renames', '--raw', '--no-ext-diff', baseTree, tree]);
  if (text === null) return null;
  const parts = text.split('\0');
  const changes = new Map<string, RawChange>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === '') break;
    const fields = parts[i].slice(1).split(' ');
    const path = parts[i + 1];
    if (fields.length !== 5 || changes.has(path)) return null;
    changes.set(path, { oldMode: fields[0], newMode: fields[1], status: fields[4] });
  }
  return changes;
}

export async function commitTree(
  ctx: GitContext,
  tree: string,
  parent: string,
  message: string,
): Promise<string | null> {
  const commit = (await git(ctx, ['commit-tree', tree, '-p', parent, '-m', message]))?.trim() ?? '';
  return /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}

/** A plain push that creates one branch. It never forces: a branch that exists makes git refuse, and the caller reads the remote. */
export async function pushNewBranch(ctx: GitContext, commit: string, branch: string): Promise<boolean> {
  const pushed = await git(
    ctx,
    ['push', '--porcelain', '--quiet', '--', ctx.remoteUrl, commit + ':refs/heads/' + branch],
    { network: true },
  );
  return pushed !== null;
}
