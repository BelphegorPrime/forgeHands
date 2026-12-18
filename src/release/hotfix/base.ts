import { closesFence, type FenceMark, openingFence } from '../../utils/markdown-fence.ts';
import { compareSemVer, formatSemVer, matchTag, parseSemVer } from '../semver.ts';

const maintenanceBranch = /^release\/(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const fullSha = (value: string) => /^[0-9a-f]{40}$/.test(value) && /[1-9a-f]/.test(value);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

export interface HotfixReleaseRef {
  tag: string;
  commitSha: string;
  published: boolean;
}

export type HotfixBranchEvidence =
  { kind: 'absent' } | { kind: 'unknown' } | { kind: 'present'; branch: string; tip: string; verifiedAncestor: string };

type BaseDirective = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'explicit'; value: string };
export type TicketBase = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'explicit'; branch: string };

// A Base line inside a fenced block is quoted text. The block rules are the shared ones, so this reads the body as the forges render it.
function scanBaseFromBody(body: string): BaseDirective {
  let fence: FenceMark | null = null;
  let base: string | null = null;
  for (const line of body.split('\n')) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    const opening = openingFence(line);
    if (opening) {
      fence = opening;
      continue;
    }
    const candidate = /^ {0,3}Base:\s*(\S+)\s*$/i.exec(line)?.[1];
    if (/^ {0,3}Base:/i.test(line) && (base !== null || !candidate)) return { kind: 'invalid' };
    if (candidate) base = candidate;
  }
  return base === null ? { kind: 'absent' } : { kind: 'explicit', value: base };
}

export function hotfixBaseFromBody(body: string): string | null {
  const directive = scanBaseFromBody(body);
  return directive.kind === 'explicit' ? directive.value : null;
}

export function ticketBaseFromBody(body: string): TicketBase {
  const directive = scanBaseFromBody(body.replace(/\r\n?/g, '\n'));
  if (directive.kind !== 'explicit') return directive;
  if (maintenanceBranch.test(directive.value)) return { kind: 'explicit', branch: directive.value };
  const tag = matchTag(directive.value, 'v{version}');
  if (tag !== null && tag.prerelease.length === 0)
    return { kind: 'explicit', branch: 'release/' + tag.major + '.' + tag.minor };
  return { kind: 'invalid' };
}

/** All publication and ancestry evidence must come from the trusted forge/Git, not the issue. */
export function planHotfixBase(input: {
  base: string | null;
  authorizedHuman: boolean;
  refsComplete: boolean;
  releases: readonly HotfixReleaseRef[];
  observedBranch: HotfixBranchEvidence;
}) {
  if (!input.authorizedHuman) return blocked('hotfix_requires_human');
  const base = input.base;
  if (!base) return blocked('hotfix_base_required');
  const namedBranch = maintenanceBranch.exec(base);
  const namedTag = namedBranch ? null : matchTag(base, 'v{version}');
  if (!namedBranch && (!namedTag || namedTag.prerelease.length !== 0)) return blocked('hotfix_requires_stable_line');
  const line = namedBranch ? parseSemVer(namedBranch[1] + '.' + namedBranch[2] + '.0') : namedTag;
  if (!line || !input.refsComplete) return blocked('hotfix_refs_unverified');

  const tags = new Map<string, HotfixReleaseRef>();
  for (const release of input.releases) {
    if (tags.has(release.tag) || !fullSha(release.commitSha)) return blocked('hotfix_refs_unverified');
    tags.set(release.tag, release);
  }
  if (namedTag && !tags.get(base)?.published) return blocked('hotfix_base_not_published');

  // Never downgrade to the ticket's old patch: anchor the line at its latest stable tag.
  const series = [...tags.values()].flatMap((release) => {
    const version = matchTag(release.tag, 'v{version}');
    return version && version.prerelease.length === 0 && version.major === line.major && version.minor === line.minor
      ? [{ ...release, version }]
      : [];
  });
  const latest = series.sort((a, b) => compareSemVer(b.version, a.version))[0];
  if (!latest?.published) return blocked('hotfix_latest_patch_unverified');
  if (latest.version.patch >= Number.MAX_SAFE_INTEGER) return blocked('hotfix_patch_overflow');

  const branch = 'release/' + line.major + '.' + line.minor;
  const observed = input.observedBranch;
  if (observed.kind === 'unknown') return blocked('hotfix_branch_unverified');
  if (
    observed.kind === 'present' &&
    (observed.branch !== branch || !fullSha(observed.tip) || observed.verifiedAncestor !== latest.commitSha)
  )
    return blocked('hotfix_branch_not_on_line');

  const nextVersion = formatSemVer({ ...latest.version, patch: latest.version.patch + 1 });
  return {
    status: 'planned',
    branch,
    baseTag: latest.tag,
    baseSha: observed.kind === 'present' ? observed.tip : latest.commitSha,
    createBranch: observed.kind === 'absent',
    nextVersion,
  } as const;
}
