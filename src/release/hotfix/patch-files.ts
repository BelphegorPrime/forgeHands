import { hotfixMetadataPaths } from '../hotfix-fix-boundary.ts';
import { readHotfixWorker } from '../hotfix-worker.ts';
import { type RcSourceCommit, renderVersionedReleaseFiles } from '../rc-proposal-files.ts';

type MetadataPath = (typeof hotfixMetadataPaths)[number];

/** Prepare exact metadata from a verified fix range and the pinned base's files. Does not write Git or grant release approval. */
export function buildHotfixPatchFiles(input: {
  binding: unknown;
  baseFiles: ReadonlyMap<string, string>;
  fixCommits: readonly RcSourceCommit[];
}) {
  const binding = readHotfixWorker(input.binding);
  if (!binding) return { status: 'blocked', reason: 'invalid_hotfix_version_binding' } as const;
  const changelogPath = 'CHANGELOG.md';
  const result = renderVersionedReleaseFiles(
    {
      versionFiles: hotfixMetadataPaths.filter((path) => path !== changelogPath),
      changelogPath,
      files: input.baseFiles,
      commits: input.fixCommits,
      releaseRelevantChanges: input.fixCommits.length > 0,
    },
    binding.baseTag.slice(1),
    binding.nextVersion,
  );
  if (result.status !== 'planned') return result;
  const files = Object.fromEntries(result.files) as Record<MetadataPath, string>;
  return {
    status: 'planned',
    version: result.version,
    tag: 'v' + result.version,
    files: Object.freeze(files),
  } as const;
}
