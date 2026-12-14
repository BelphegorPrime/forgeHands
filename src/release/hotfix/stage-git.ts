import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { agentBranch } from '../../utils/bot-rules.ts';
import type { stageHotfixMetadata } from './stage-metadata.ts';
import { readHotfixWorker } from './worker.ts';

type GitTransport = Pick<Parameters<typeof stageHotfixMetadata>[0]['transport'], 'readBranch' | 'advance'>;
const oid = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const unavailable = () => new Error('hotfix_stage_git_unverified');

/** Trusted workflow adapter. No branch names, paths, credentials or origin are taken from the PR text. */
export function createHotfixStageGit(input: {
  origin: string;
  repository: string;
  directory: string;
  token: string;
  binding: unknown;
  testLocalRemote?: string;
}): GitTransport {
  const { directory, repository, token, testLocalRemote } = input;
  const binding = readHotfixWorker(input.binding);
  const origin = URL.parse(input.origin);
  const isFixture = testLocalRemote !== undefined;
  if (
    !binding ||
    repository !== binding.repository ||
    !/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository) ||
    !isAbsolute(directory) ||
    !/^[\x21-\x7e]{1,512}$/.test(token) ||
    !origin ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    (isFixture
      ? !isAbsolute(testLocalRemote) || origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || !origin.port
      : origin.protocol !== 'https:')
  )
    throw unavailable();

  const remote = testLocalRemote ?? new URL('/' + repository + '.git', origin).href;
  const issueRef = 'refs/heads/' + agentBranch(binding.issue);
  const baseRef = 'refs/heads/' + binding.branch;
  const git = (...args: string[]) =>
    spawnSync(
      'git',
      [
        '-c',
        'http.followRedirects=false',
        '-c',
        'credential.helper=',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'push.followTags=false',
        ...args,
      ],
      {
        cwd: directory,
        timeout: 10_000,
        maxBuffer: 8_192,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: '/usr/bin:/bin',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_ALLOW_PROTOCOL: isFixture ? 'file' : 'https',
          ...(isFixture
            ? {}
            : {
                GIT_CONFIG_COUNT: '1',
                GIT_CONFIG_KEY_0: 'http.' + remote + '.extraHeader',
                GIT_CONFIG_VALUE_0: 'Authorization: token ' + token,
              }),
        },
      },
    );
  function remoteTip(ref: string) {
    const result = git('ls-remote', '--exit-code', '--refs', '--', remote, ref);
    if (result.status === 2) return null;
    const [sha, observed, extra] = result.stdout?.trimEnd().split(/\t|\n/) ?? [];
    if (result.status !== 0 || !sha || !oid(sha) || observed !== ref || extra !== undefined) throw unavailable();
    return sha;
  }
  return {
    async readBranch(ref) {
      if (ref !== baseRef && ref !== issueRef) throw unavailable();
      return remoteTip(ref);
    },
    async advance(ref, expected, next) {
      if (ref !== issueRef || !oid(expected) || !oid(next) || expected === next) throw unavailable();
      const parent = git('rev-list', '--parents', '-n', '1', next);
      if (parent.status !== 0 || parent.stdout.trim() !== next + ' ' + expected) throw unavailable();
      const pushed = git(
        'push',
        '--porcelain',
        '--force-with-lease=' + ref + ':' + expected,
        '--',
        remote,
        next + ':' + ref,
      );
      if (pushed.status !== 0) throw unavailable(); // Caller reconciles by reading exact refs, never blindly retries.
    },
  };
}
