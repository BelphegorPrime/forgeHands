import { z } from 'zod';
import { decodeWith } from '../utils/decoder.ts';
import { compareSemVer, formatSemVer, matchTag } from './semver.ts';

export interface RcSourceCommit {
  sha: string;
  subject: string;
}

interface ProposalInput {
  previousTag: string;
  tag: string;
  tagPattern: string;
  prerelease: string;
  versionFiles: readonly string[];
  changelogPath: string;
  files: ReadonlyMap<string, string>;
  // The caller must observe this exact range and its relevant changes from Git, not an issue body.
  commits: readonly RcSourceCommit[];
  releaseRelevantChanges: boolean;
}

const fail = (reason: string) => ({ status: 'blocked', reason }) as const;
const safePath = (value: string) =>
  value.length <= 160 &&
  value.split('/').every((part) => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..') &&
  !value.split('/').some((part) => part.startsWith('.'));
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Only checks the shape of a version file. The rewrite below must keep every key of the file, so the raw object is used, never a schema's output.
export const decodeVersionFile = (previous: string) => decodeWith(z.looseObject({ version: z.literal(previous) }));
export const decodeLockFile = (previous: string) =>
  decodeWith(
    z.looseObject({
      version: z.literal(previous),
      packages: z.looseObject({ '': z.looseObject({ version: z.literal(previous) }) }),
    }),
  );

// Keep serialization of the relevant file families predictable. All input is from the pinned base.
function versionJson(source: string, previous: string, next: string, isLock: boolean) {
  const input: unknown = JSON.parse(source);
  if (!(isLock ? decodeLockFile(previous) : decodeVersionFile(previous))(input).ok) return null;
  const file = input as Record<string, unknown>;
  let updated: Record<string, unknown> = { ...file, version: next };
  if (isLock) {
    const packages = file.packages as Record<string, unknown>;
    const root = packages[''] as Record<string, unknown>;
    updated = { ...file, version: next, packages: { ...packages, '': { ...root, version: next } } };
  }
  // An unexpected JSON format needs operator review, not a bulk reformat bundled into a release.
  if (JSON.stringify(file, null, 2) + '\n' !== source) return null;
  return JSON.stringify(updated, null, 2) + '\n';
}

function versionOpenApi(source: string, previous: string, next: string) {
  const lines = source.split('\n');
  const start = lines.indexOf('info:');
  if (start < 0 || lines.lastIndexOf('info:') !== start) return null;
  let end = start + 1;
  while (end < lines.length && !/^\S/.test(lines[end])) end++;
  const indexes = Array.from({ length: end - start - 1 }, (_, idx) => idx + start + 1).filter((idx) =>
    /^ {2}version:/.test(lines[idx]),
  );
  if (indexes.length !== 1 || lines[indexes[0]] !== '  version: ' + previous) return null;
  lines[indexes[0]] = '  version: ' + next;
  return lines.join('\n');
}

// Commit subjects are text only, not Markdown, and no instructions or descriptions get interpreted here.
const plainSubject = (value: string) =>
  value
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} ,.:()!?-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

export function buildRcProposalFiles(input: ProposalInput) {
  const previous = matchTag(input.previousTag, input.tagPattern);
  const next = matchTag(input.tag, input.tagPattern);
  if (
    !previous ||
    !next ||
    next.prerelease.length !== 2 ||
    next.prerelease[0] !== input.prerelease ||
    !/^[1-9][0-9]*$/.test(next.prerelease[1]) ||
    compareSemVer(next, previous) <= 0
  )
    return fail('invalid_release_versions');

  return renderVersionedReleaseFiles(input, formatSemVer(previous), formatSemVer(next));
}

type RenderInput = Pick<
  ProposalInput,
  'versionFiles' | 'changelogPath' | 'files' | 'commits' | 'releaseRelevantChanges'
>;

/** Mechanical rendering only. The matching workflow is responsible for authenticating the release policy and commit range. */
export function renderVersionedReleaseFiles(input: RenderInput, oldVersion: string, newVersion: string) {
  const paths = [...input.versionFiles, input.changelogPath];
  if (paths.length < 2 || paths.length > 10 || new Set(paths).size !== paths.length || !paths.every(safePath))
    return fail('invalid_release_paths');
  if (!input.releaseRelevantChanges || input.commits.length === 0) return fail('no_release_relevant_changes');
  if (
    input.commits.length > 1000 ||
    new Set(input.commits.map(({ sha }) => sha)).size !== input.commits.length ||
    input.commits.some(({ sha, subject }) => !oid.test(sha) || !/[1-9a-f]/.test(sha) || subject.length > 4096)
  )
    return fail('incomplete_release_range');

  const result = new Map<string, string>();
  for (const path of input.versionFiles) {
    const original = input.files.get(path);
    if (!original || original.length > 2_000_000) return fail('missing_release_file');
    try {
      const file = path.split('/').at(-1);
      const updated =
        file === 'package.json' || file === 'package-lock.json'
          ? versionJson(original, oldVersion, newVersion, file === 'package-lock.json')
          : file === 'openapi.yaml'
            ? versionOpenApi(original, oldVersion, newVersion)
            : null;
      if (!updated) return fail('unsupported_or_stale_version_file');
      result.set(path, updated);
    } catch {
      return fail('unsupported_or_stale_version_file');
    }
  }

  const changelog = input.files.get(input.changelogPath);
  if (!changelog || changelog.length > 2_000_000) return fail('missing_release_file');
  const firstHeading = changelog.indexOf('\n## ');
  if (firstHeading < 0) return fail('changelog_base_does_not_match');
  // An Unreleased section (AGENTS.md: feature pull requests write their entries under it) becomes the release's section: its
  // hand-written body stays as it is, and the commit entries follow it. The released history below it must start with the old version.
  const unreleased = changelog.slice(firstHeading + 1).split('\n', 1)[0] === '## Unreleased';
  const baseStart = unreleased ? changelog.indexOf('\n## ', firstHeading + 1) : firstHeading;
  if (
    baseStart < 0 ||
    changelog
      .slice(baseStart + 4)
      .split('\n', 1)[0]
      .split(' - ')[0] !== oldVersion
  )
    return fail('changelog_base_does_not_match');
  const entries = input.commits.map(({ sha, subject }) => '- ' + sha.slice(0, 12) + ' ' + plainSubject(subject));
  const tail = changelog.slice(baseStart);
  result.set(
    input.changelogPath,
    unreleased
      ? changelog.slice(0, firstHeading) +
          changelog.slice(firstHeading, baseStart).replace(/^\n## Unreleased/, '\n## ' + newVersion) +
          entries.join('\n') +
          '\n' +
          tail
      : changelog.slice(0, firstHeading) + '\n## ' + newVersion + '\n\n' + entries.join('\n') + '\n' + tail,
  );
  return { status: 'planned', version: newVersion, files: result } as const;
}
