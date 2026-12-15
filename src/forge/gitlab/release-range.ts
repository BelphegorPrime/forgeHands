import type { Transport } from '../../types/forge.ts';

const METADATA_CAP = 128 * 1024;
const COMPARE_CAP = 2 * 1024 * 1024;
const MAX_COMMITS = 60;
const oid = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) && /[1-9a-f]/.test(value);

/** This adapter uses the authenticated GitLab transport. It never gives that transport to the worker. */
export async function readGitlabReleaseRange(call: Transport, repository: string, baselineTag: string) {
  if (
    !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/.test(repository) ||
    repository.split('/').some((part) => part === '.' || part === '..') ||
    !baselineTag ||
    baselineTag.length > 255 ||
    baselineTag === '.' ||
    baselineTag === '..'
  )
    return null;
  const get = (path: string, cap = METADATA_CAP) => call(repository, 'GET', path, undefined, cap);
  const snapshot = async () => {
    const project = await get('');
    const branch = project?.default_branch;
    const projectId = project?.id;
    if (
      !Number.isSafeInteger(projectId) ||
      projectId <= 0 ||
      typeof project?.path_with_namespace !== 'string' ||
      project.path_with_namespace.toLowerCase() !== repository ||
      typeof branch !== 'string' ||
      !branch ||
      branch.length > 255 ||
      branch === '.' ||
      branch === '..'
    )
      return null;
    const [branchData, tagData] = await Promise.all([
      get('/repository/branches/' + encodeURIComponent(branch)),
      get('/repository/tags/' + encodeURIComponent(baselineTag)),
    ]);
    const source = branchData?.commit?.id;
    // GitLab's tag target may be an annotated tag object. Use the peeled commit instead.
    const baseline = tagData?.commit?.id;
    if (
      branchData?.name !== branch ||
      branchData.default !== true ||
      branchData.protected !== true ||
      tagData?.name !== baselineTag ||
      !oid(baseline) ||
      !oid(source) ||
      baseline.length !== source.length ||
      baseline === source
    )
      return null;
    return { projectId, branch, baseline, source };
  };

  try {
    const before = await snapshot();
    if (!before) return null;
    const { baseline, source } = before;
    // A direct comparison computes baseline..source, but only a merge-base check proves
    // that the selected release is on the protected branch's history.
    const base = await get(
      '/repository/merge_base?' +
        new URLSearchParams([
          ['refs[]', baseline],
          ['refs[]', source],
        ]),
    );
    if (base?.id !== baseline) return null;
    const compare = await get(
      '/repository/compare?' + new URLSearchParams({ from: baseline, to: source, straight: 'true' }),
      COMPARE_CAP,
    );
    // GitLab guarantees a complete commits array for authenticated comparisons.
    // Still block on timeouts, oversized responses and contradictory/malformed payloads.
    if (
      compare?.compare_timeout !== false ||
      compare.compare_same_ref !== false ||
      compare.commit?.id !== source ||
      !Array.isArray(compare.commits) ||
      compare.commits.length === 0 ||
      compare.commits.length > MAX_COMMITS
    )
      return null;
    const seen = new Set([baseline]);
    const changes: { sha: string; subject: string }[] = [];
    for (const commit of compare.commits) {
      const sha = commit?.id;
      const subject = commit?.title;
      if (
        !oid(sha) ||
        sha.length !== source.length ||
        seen.has(sha) ||
        typeof subject !== 'string' ||
        subject.length > 512 ||
        /[\r\n\x00]/.test(subject)
      )
        return null;
      seen.add(sha);
      changes.push({ sha, subject });
    }
    if (!seen.has(source)) return null;
    const after = await snapshot();
    if (
      !after ||
      after.projectId !== before.projectId ||
      after.branch !== before.branch ||
      after.baseline !== baseline ||
      after.source !== source
    )
      return null;

    // Stable across API ordering changes; the orchestrator binds the exact list into its receipt.
    changes.sort((a, b) => (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0));
    return { baselineTag, baseline, source, changes };
  } catch {
    return null;
  }
}
