import { parseReleaseRequest, type BumpKind } from './request.ts';
import {
  compareSemVer,
  formatSemVer,
  latestVersion,
  parseSemVer,
  renderTag,
  splitTagPattern,
  type SemVer,
} from './semver.ts';

export type ResolveInput = {
  title: string;
  body: string;
  tags: string[];
  tagPattern: string;
  prereleaseIdentifier: string;
};
export type ResolveResult =
  | { ok: true; version: string; tag: string; previous: string | null }
  | { ok: false; error: string };

function bumpVersion(bump: BumpKind, latest: SemVer | null, id: string, latestTag: string | null): SemVer | string {
  const { major, minor, patch, prerelease } = latest ?? { major: 0, minor: 0, patch: 0, prerelease: [] };
  switch (bump) {
    case 'patch':
      return { major, minor, patch: patch + 1, prerelease: [] };
    case 'minor':
      return { major, minor: minor + 1, patch: 0, prerelease: [] };
    case 'major':
      return { major: major + 1, minor: 0, patch: 0, prerelease: [] };
    case 'final':
      return prerelease.length
        ? { major, minor, patch, prerelease: [] }
        : 'There is no prerelease to finalize; request another bump or an explicit version.';
    case 'rc': {
      if (!prerelease.length) return { major, minor, patch: patch + 1, prerelease: [id, '1'] };
      const [series, counter] = prerelease;
      if (prerelease.length !== 2 || series !== id || !/^\d+$/.test(counter)) {
        return `Latest tag ${latestTag} is not in the ${id}.N prerelease series; finalize it or request an explicit newer version.`;
      }
      return { major, minor, patch, prerelease: [id, String(BigInt(counter) + 1n)] };
    }
  }
}

export function resolveReleaseVersion({
  title,
  body,
  tags,
  tagPattern,
  prereleaseIdentifier: id,
}: ResolveInput): ResolveResult {
  if (!splitTagPattern(tagPattern)) {
    return { ok: false, error: 'The tag pattern is invalid; include exactly one {version} placeholder.' };
  }
  if (id.includes('.') || !parseSemVer(`0.0.0-${id}`)) {
    return {
      ok: false,
      error:
        'The prerelease identifier is invalid; use one SemVer identifier, such as rc, without leading zeros if it is numeric.',
    };
  }
  const parsed = parseReleaseRequest(title, body);
  if (!parsed.ok) return parsed;

  const latest = latestVersion(tags, tagPattern);
  const previous = latest && formatSemVer(latest);
  const latestTag = previous && renderTag(tagPattern, previous);
  const { request } = parsed;
  let next: SemVer;
  if (request.kind === 'version') {
    const explicit = parseSemVer(request.version);
    if (!explicit) {
      return {
        ok: false,
        error: `Version ${JSON.stringify(request.version.slice(0, 80))} is invalid; use SemVer without build metadata, such as 1.2.3.`,
      };
    }
    if (latest && compareSemVer(explicit, latest) <= 0) {
      return {
        ok: false,
        error: `The requested version is equal to or below the latest tag ${latestTag}; request a strictly newer version.`,
      };
    }
    next = explicit;
  } else {
    const bumped = bumpVersion(request.bump, latest, id, latestTag);
    if (typeof bumped === 'string') return { ok: false, error: bumped };
    if (![bumped.major, bumped.minor, bumped.patch].every(Number.isSafeInteger)) {
      return {
        ok: false,
        error: 'The bump exceeds the supported SemVer core range; request a version with smaller components.',
      };
    }
    next = bumped;
  }
  const version = formatSemVer(next);
  return { ok: true, version, tag: renderTag(tagPattern, version), previous };
}
