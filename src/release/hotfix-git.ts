import { spawnSync } from 'node:child_process';
import { type HotfixReleaseRef, planHotfixBase } from './hotfix-base.ts';
import { matchTag } from './semver.ts';

interface GitHotfixInput {
  directory: string;
  base: string | null;
  authorizedHuman: boolean;
  refsComplete: boolean;
  releases: readonly HotfixReleaseRef[];
}

/** Inspect an already fetched checkout. Published status is supplied by the release verifier, never inferred from Git. */
export function inspectHotfixGit(input: GitHotfixInput) {
  const hints = planHotfixBase({ ...input, observedBranch: { kind: 'absent' } });
  if (hints.status !== 'planned') return hints;
  if (input.releases.length > 1000) return { status: 'blocked', reason: 'hotfix_refs_unverified' } as const;

  const git = (...args: string[]) =>
    spawnSync('git', args, {
      cwd: input.directory,
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 256 * 1024,
      env: {
        ...process.env,
        GIT_ALLOW_PROTOCOL: '',
        GIT_NO_LAZY_FETCH: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
      },
      stdio: ['ignore', 'pipe', 'ignore'],
    });

  const ref = 'refs/remotes/origin/' + hints.branch;
  const [major, minor] = hints.branch.slice('release/'.length).split('.').map(Number);
  const localTags = git('tag', '--list');
  if (localTags.status !== 0) return { status: 'blocked', reason: 'hotfix_refs_unverified' } as const;
  const sameLine = (tag: string) => {
    const version = matchTag(tag, 'v{version}');
    return version && version.major === major && version.minor === minor && version.prerelease.length === 0;
  };
  const relevant = input.releases.filter((release) => sameLine(release.tag));
  const localStable = localTags.stdout
    .split('\n')
    .filter((tag) => sameLine(tag))
    .sort();
  if (JSON.stringify(localStable) !== JSON.stringify(relevant.map((release) => release.tag).sort()))
    return { status: 'blocked', reason: 'hotfix_refs_unverified' } as const;
  for (const release of relevant) {
    const peeled = git('rev-parse', '--verify', 'refs/tags/' + release.tag + '^{commit}');
    if (peeled.status !== 0 || peeled.stdout.trim() !== release.commitSha)
      return { status: 'blocked', reason: 'hotfix_refs_unverified' } as const;
  }

  const exists = git('show-ref', '--verify', '--quiet', ref);
  if (exists.status === 1) return hints;
  if (exists.status !== 0) return { status: 'blocked', reason: 'hotfix_branch_unverified' } as const;
  const resolved = git('rev-parse', '--verify', ref + '^{commit}');
  if (resolved.status !== 0) return { status: 'blocked', reason: 'hotfix_branch_unverified' } as const;
  const tip = resolved.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tip)) return { status: 'blocked', reason: 'hotfix_branch_unverified' } as const;
  const ancestry = git('merge-base', '--is-ancestor', hints.baseSha, tip);
  if (ancestry.status !== 0) return { status: 'blocked', reason: 'hotfix_branch_not_on_line' } as const;
  return planHotfixBase({
    ...input,
    observedBranch: { kind: 'present', branch: hints.branch, tip, verifiedAncestor: hints.baseSha },
  });
}
