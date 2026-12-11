import { type Decoder, decodeIssue } from '../utils/decoder.ts';

export type SemVer = { major: number; minor: number; patch: number; prerelease: string[] };

const IDENTIFIER_CHARS = /^[0-9A-Za-z-]+$/;
const ALL_DIGITS = /^\d+$/;

function parseCoreComponent(part: string): number | null {
  if (part === '' || !ALL_DIGITS.test(part)) return null;
  if (part.length > 1 && part.startsWith('0')) return null;
  const value = Number(part);
  if (!Number.isSafeInteger(value)) return null;
  return value;
}

export const decodeSemVer: Decoder<SemVer> = (text) => {
  if (typeof text !== 'string') return decodeIssue('invalid_type');
  if (text === '' || text.trim() !== text) return decodeIssue('invalid_format');
  if (text.startsWith('v')) return decodeIssue('invalid_format');
  if (text.includes('+')) return decodeIssue('invalid_format');

  let core = text;
  let prereleasePart: string | undefined;
  const dashIndex = text.indexOf('-');
  if (dashIndex !== -1) {
    core = text.slice(0, dashIndex);
    prereleasePart = text.slice(dashIndex + 1);
  }

  const coreParts = core.split('.');
  if (coreParts.length !== 3) return decodeIssue('invalid_format');
  const major = parseCoreComponent(coreParts[0]);
  const minor = parseCoreComponent(coreParts[1]);
  const patch = parseCoreComponent(coreParts[2]);
  if (major === null) return decodeIssue('invalid_format', ['major']);
  if (minor === null) return decodeIssue('invalid_format', ['minor']);
  if (patch === null) return decodeIssue('invalid_format', ['patch']);

  const prerelease: string[] = [];
  if (prereleasePart !== undefined) {
    const ids = prereleasePart.split('.');
    for (const [index, id] of ids.entries()) {
      if (!IDENTIFIER_CHARS.test(id) || (ALL_DIGITS.test(id) && id.length > 1 && id.startsWith('0')))
        return decodeIssue('invalid_format', ['prerelease', index]);
      prerelease.push(id);
    }
  }

  return { ok: true, value: { major, minor, patch, prerelease } };
};

export function parseSemVer(text: string): SemVer | null {
  const result = decodeSemVer(text);
  return result.ok ? result.value : null;
}

export function formatSemVer(version: SemVer): string {
  let out = `${version.major}.${version.minor}.${version.patch}`;
  if (version.prerelease.length > 0) {
    out += '-' + version.prerelease.join('.');
  }
  return out;
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = ALL_DIGITS.test(a);
  const bNum = ALL_DIGITS.test(b);
  if (aNum && bNum) {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (aNum) return -1;
  if (bNum) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.prerelease.length > 0;
  const bPre = b.prerelease.length > 0;
  if (aPre && !bPre) return -1;
  if (!aPre && bPre) return 1;
  if (!aPre && !bPre) return 0;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const c = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (c !== 0) return c;
  }
  return a.prerelease.length - b.prerelease.length;
}

type TagPattern = { prefix: string; suffix: string };

export const decodeTagPattern: Decoder<TagPattern> = (pattern) => {
  if (typeof pattern !== 'string') return decodeIssue('invalid_type');
  const token = '{version}';
  const first = pattern.indexOf(token);
  if (first === -1 || pattern.indexOf(token, first + token.length) !== -1) return decodeIssue('invalid_format');
  return { ok: true, value: { prefix: pattern.slice(0, first), suffix: pattern.slice(first + token.length) } };
};

export function splitTagPattern(pattern: string): TagPattern | null {
  const result = decodeTagPattern(pattern);
  return result.ok ? result.value : null;
}

export function matchTag(tag: string, pattern: string): SemVer | null {
  const split = splitTagPattern(pattern);
  if (split === null) return null;
  if (!tag.startsWith(split.prefix)) return null;
  if (!tag.endsWith(split.suffix)) return null;
  const middle = tag.slice(split.prefix.length, tag.length - split.suffix.length);
  return parseSemVer(middle);
}

export function renderTag(pattern: string, version: string): string {
  const split = splitTagPattern(pattern);
  if (split === null) throw new Error('invalid tag pattern: ' + pattern);
  return split.prefix + version + split.suffix;
}

export function latestVersion(tags: string[], pattern: string): SemVer | null {
  let best: SemVer | null = null;
  for (const tag of tags) {
    const version = matchTag(tag, pattern);
    if (version === null) continue;
    if (best === null || compareSemVer(version, best) > 0) best = version;
  }
  return best;
}
