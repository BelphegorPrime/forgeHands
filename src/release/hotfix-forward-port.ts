import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { proveHotfixFixBoundary } from './hotfix-fix-boundary.ts';

interface ForwardPortInput {
  /** Trusted, freshly fetched Git snapshot. Never a path supplied in a ticket. */
  directory: string;
  pullNumber: number;
  releaseBranch: string;
  defaultBranch: string;
  releaseBaseSha: string;
  approvedHeadSha: string;
  mergedSha: string;
  defaultSha: string;
}

const sha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

/** Prepare a single reversible forward-port patch without touching any ref in the source checkout or forge. */
export function prepareHotfixForwardPort(input: ForwardPortInput) {
  return prepareForwardPort(input);
}

type ReleaseFiles = Pick<Parameters<typeof proveHotfixFixBoundary>[0], 'fixSha' | 'expectedMetadata'>;

/** The publish-integrated path must use the reviewed split and carry only the bug fix to main. */
export function prepareVerifiedHotfixForwardPort(input: ForwardPortInput & ReleaseFiles) {
  return prepareForwardPort(input, { fixSha: input.fixSha, expectedMetadata: input.expectedMetadata });
}

function prepareForwardPort(input: ForwardPortInput, files?: ReleaseFiles) {
  const {
    directory,
    pullNumber,
    releaseBranch,
    defaultBranch,
    releaseBaseSha,
    approvedHeadSha,
    mergedSha,
    defaultSha,
  } = input;
  if (
    !isAbsolute(directory) ||
    !Number.isSafeInteger(pullNumber) ||
    pullNumber < 1 ||
    !/^release\/(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(releaseBranch) ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(defaultBranch) ||
    defaultBranch.startsWith('release/') ||
    ![releaseBaseSha, approvedHeadSha, mergedSha, defaultSha].every(sha)
  )
    return blocked('forward_port_invalid_evidence');

  const work = mkdtempSync(join(tmpdir(), 'forgehands-forward-port-'));
  const runGit = (cwd: string, input: Buffer | undefined, args: string[]) =>
    spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd,
      input,
      timeout: 10000,
      maxBuffer: 1024 * 1024,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'],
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
  const git = (cwd: string, ...args: string[]) => runGit(cwd, undefined, args);
  const read = (cwd: string, ...args: string[]) => {
    const result = git(cwd, ...args);
    return result.status === 0 ? result.stdout.toString('utf8').trim() : null;
  };
  try {
    if (
      git(work, 'init', '-q').status !== 0 ||
      read(directory, 'rev-parse', '--verify', 'refs/remotes/origin/' + defaultBranch + '^{commit}') !== defaultSha ||
      read(directory, 'rev-parse', '--verify', 'refs/remotes/origin/' + releaseBranch + '^{commit}') !== mergedSha
    )
      return blocked('forward_port_refs_changed');

    if (
      git(
        work,
        'fetch',
        '-q',
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        directory,
        mergedSha,
        defaultSha,
        approvedHeadSha,
      ).status !== 0
    )
      return blocked('forward_port_unavailable');

    // The merge must be based on the verified line tip and produce the exact reviewed tree.
    // A non-merge commit is accepted only for a single-parent fast-forward or squash on that base.
    const history = read(work, 'rev-list', '--parents', '-n', '1', mergedSha)?.split(' ') ?? [];
    const landedTree = read(work, 'rev-parse', mergedSha + '^{tree}');
    if (
      history[0] !== mergedSha ||
      history[1] !== releaseBaseSha ||
      (history.length !== 2 && history.length !== 3) ||
      (history.length === 3 && history[2] !== approvedHeadSha) ||
      !landedTree ||
      landedTree !== read(work, 'rev-parse', approvedHeadSha + '^{tree}') ||
      git(work, 'merge-base', '--is-ancestor', releaseBaseSha, approvedHeadSha).status !== 0
    )
      return blocked('forward_port_merge_unverified');

    const boundary = files
      ? proveHotfixFixBoundary({
          directory: work,
          baseSha: releaseBaseSha,
          reviewedSha: approvedHeadSha,
          ...files,
        })
      : undefined;
    if (files && boundary?.status !== 'verified') return blocked('forward_port_fix_boundary_unverified');

    if (git(work, 'merge-base', '--is-ancestor', mergedSha, defaultSha).status === 0)
      return { status: 'already_applied' } as const;

    if (git(work, 'checkout', '-q', '--detach', defaultSha).status !== 0) return blocked('forward_port_unavailable');
    if (boundary?.status === 'verified') {
      // Binary delta from the pinned base to the verified fix, not the reviewed release metadata.
      const fix = git(
        work,
        'diff',
        '--binary',
        '--full-index',
        '--no-ext-diff',
        '--no-textconv',
        releaseBaseSha,
        boundary.fixSha,
        '--',
      );
      if (fix.status !== 0 || !fix.stdout.length) return blocked('forward_port_unavailable');
      if (runGit(work, fix.stdout, ['apply', '--reverse', '--check', '--index']).status === 0)
        return { status: 'already_applied' } as const;
      if (runGit(work, fix.stdout, ['apply', '--3way', '--index']).status !== 0)
        return blocked('forward_port_conflict');
      if (git(work, 'diff', '--cached', '--quiet').status === 0) return { status: 'already_applied' } as const;
      if (
        git(work, 'commit', '-qm', 'fix: forward-port the verified hotfix', '-m', 'Hotfix merge: ' + mergedSha)
          .status !== 0
      )
        return blocked('forward_port_unavailable');
    } else {
      const pick = git(work, 'cherry-pick', '-x', ...(history.length === 3 ? ['-m', '1'] : []), mergedSha);
      if (pick.status !== 0) {
        const unmerged = read(work, 'diff', '--name-only', '--diff-filter=U');
        if (unmerged) return blocked('forward_port_conflict');
        if (
          read(work, 'rev-parse', '--verify', 'CHERRY_PICK_HEAD') === mergedSha &&
          git(work, 'diff', '--cached', '--quiet').status === 0
        )
          return { status: 'already_applied' } as const;
        return blocked('forward_port_unavailable');
      }
    }
    const patch = git(work, 'format-patch', '-1', '--stdout', '--binary', 'HEAD');
    if (patch.status !== 0 || !patch.stdout.length) return blocked('forward_port_unavailable');
    return {
      status: 'planned',
      branch: 'ai/forward-' + pullNumber,
      destination: defaultBranch,
      destinationSha: defaultSha,
      sourceSha: mergedSha,
      patch: patch.stdout.toString('utf8'),
    } as const;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
