import { htmlCommentCarry } from '../utils/markers.ts';
import { compareSemVer, parseSemVer } from './semver.ts';

const fields = ['version', 'theme', 'max features', 'off limits', 'breaking', 'target date'] as const;
type Field = (typeof fields)[number];
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const fieldPattern = /^(Version|Theme|Max features|Off limits|Breaking|Target date):[ \t]*(.*)$/i;

/** Takes only top-level plan fields. Git/version policy and operator authorization are separate gates. */
export function parseReleasePlanRequest(body: string) {
  if (
    typeof body !== 'string' ||
    Buffer.byteLength(body) > 16_384 ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(body)
  )
    return blocked('release_plan_invalid_body');
  const seen = new Map<Field, string>();
  let fence: { count: number; char: string } | null = null;
  let comment = false;
  for (const raw of body.split(/\r?\n/)) {
    if (fence) {
      const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(raw);
      if (match && match[1][0] === fence.char && match[1].length >= fence.count) fence = null;
      continue;
    }
    const carried = htmlCommentCarry(raw, comment);
    if (carried !== null) {
      // Ignore the whole line when a comment opens/closes to prevent commented fields being read as policy.
      comment = carried;
      continue;
    }
    const start = /^ {0,3}(`{3,}|~{3,})/.exec(raw);
    if (start) {
      fence = { char: start[1][0], count: start[1].length };
      continue;
    }
    const match = fieldPattern.exec(raw);
    if (!match) continue;
    const field = match[1].toLowerCase() as Field;
    if (seen.has(field)) return blocked('release_plan_duplicate_field');
    seen.set(field, match[2].trim());
  }
  if (fence || comment) return blocked('release_plan_unclosed_block');
  const version = seen.get('version') ?? '';
  const theme = seen.get('theme') ?? '';
  const count = seen.get('max features') ?? '';
  const offLimits = seen.get('off limits');
  const breaking = seen.get('breaking');
  const targetDate = seen.get('target date');
  const semver = parseSemVer(version);
  if (!semver || semver.prerelease.length) return blocked('release_plan_invalid_target_version');
  if (!theme || theme.length > 200 || offLimits === undefined || !offLimits || offLimits.length > 500)
    return blocked('release_plan_invalid_theme_or_limits');
  if (!/^(?:[1-9]|1\d|20)$/.test(count) || (breaking !== 'yes' && breaking !== 'no'))
    return blocked('release_plan_invalid_limits');
  if (targetDate !== undefined) {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? new Date(targetDate + 'T00:00:00Z') : null;
    if (!date || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== targetDate)
      return blocked('release_plan_invalid_date');
  }
  return {
    status: 'parsed',
    request: { version, theme, maxFeatures: Number(count), offLimits, breakingAllowed: breaking === 'yes', targetDate },
  } as const;
}

/** Never silently change what the operator selected. A breaking version conflict requires a new decision. */
export function checkReleasePlanVersion(baseline: string, target: string, hasBreakingChanges: boolean) {
  const prior = parseSemVer(baseline);
  const next = parseSemVer(target);
  if (!prior || !next || next.prerelease.length || compareSemVer(next, prior) <= 0)
    return blocked('release_plan_invalid_version_range');
  if (hasBreakingChanges && next.major <= prior.major) return blocked('release_plan_breaking_requires_major');
  return { status: 'matched' } as const;
}

/** With RELEASE_BREAKING_MAJOR_PROPOSAL off (the default) a breaking selection on a minor target stays blocked, as before. On, it is proposed as the next major. The requested version stays in the request; only the proposal changes. */
export function proposedReleaseVersion(
  baseline: string,
  target: string,
  hasBreakingChanges: boolean,
  proposeNextMajor: boolean,
) {
  const check = checkReleasePlanVersion(baseline, target, hasBreakingChanges);
  if (check.status === 'matched') return { status: 'matched', version: target } as const;
  if (!proposeNextMajor || check.reason !== 'release_plan_breaking_requires_major') return check;
  const prior = parseSemVer(baseline);
  if (!prior) return blocked('release_plan_invalid_version_range');
  return { status: 'major_proposed', version: prior.major + 1 + '.0.0' } as const;
}
