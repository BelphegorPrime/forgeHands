import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';

const workflowPaths = ['.forgejo/workflows/ci.yaml', '.github/workflows/ghcr.yml'];
const validSha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const blocked = { status: 'blocked', reason: 'hotfix_ci_workflow_unverified' } as const;

/**
 * Check immutable workflow provenance, separately from the native job/run checks.
 * The caller pins the workflow commit out of band from trusted, protected history.
 * A hotfix payload or a green status is not a source for this pin.
 */
export function proveHotfixLineCi(input: {
  directory: string;
  workflowSha: string;
  baseSha: string;
  candidateSha: string;
}) {
  const { directory, workflowSha, baseSha, candidateSha } = input;
  if (!isAbsolute(directory) || ![workflowSha, baseSha, candidateSha].every(validSha)) return blocked;
  const git = (...args: string[]) =>
    spawnSync('git', args, {
      cwd: directory,
      timeout: 10_000,
      maxBuffer: 8_192,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        PATH: '/usr/bin:/bin',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    });
  for (const sha of [workflowSha, baseSha, candidateSha]) {
    const resolved = git('rev-parse', '--verify', sha + '^{commit}');
    if (resolved.status !== 0 || resolved.stdout.trim() !== sha) return blocked;
  }
  if (git('merge-base', '--is-ancestor', baseSha, candidateSha).status !== 0) return blocked;
  for (const path of workflowPaths) {
    const expected = git('ls-tree', workflowSha, '--', path);
    if (
      expected.status !== 0 ||
      !/^100644 blob [0-9a-f]{40}\t/.test(expected.stdout) ||
      !expected.stdout.endsWith('\t' + path + '\n')
    )
      return blocked;
    for (const sha of [baseSha, candidateSha]) {
      const actual = git('ls-tree', sha, '--', path);
      if (actual.status !== 0 || actual.stdout !== expected.stdout) return blocked;
    }
  }
  return { status: 'matched', workflowSha, baseSha, candidateSha } as const;
}
