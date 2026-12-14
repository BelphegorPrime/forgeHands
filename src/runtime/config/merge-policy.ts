import { parseRiskPolicy } from '../../agent/risk-config.ts';
import { decodeJsonConfigObject, decodeStringList } from '../../config-decoders.ts';
import type { Json, MergeRule } from '../../types.ts';
import { globToRegExp } from '../../utils/glob.ts';
import { REPO } from './primitives.ts';

// MERGE_POLICY: {"owner/repo": {"deny": ["stacks/**", "compose.yaml"]}}. Only the repositories named here are merged by ForgeHands,
// and only when none of the changed files matches a deny pattern. A repository without an entry is never merged automatically.
// `two_keys` of a MERGE_POLICY entry: patterns inside the deny list that merge with an independent security review instead of a human.
// Each one, taken as a literal path (wildcards become `x`), must match a deny pattern, otherwise it could never apply.
function parseTwoKeys(name: string, value: unknown, deny: string[]): string[] {
  if (value === undefined) return [];
  const decoded = decodeStringList(value);
  if (!decoded.ok || decoded.value.some((glob) => !glob.trim()))
    throw new Error('MERGE_POLICY: two_keys of ' + name + ' must be a list of patterns');
  if (!deny.length && decoded.value.length) throw new Error('MERGE_POLICY: two_keys of ' + name + ' needs a deny list');
  const denyRules = deny.map(globToRegExp);
  for (const glob of decoded.value) {
    const literal = glob.replace(/\*+/g, 'x').replace(/\?/g, 'x');
    if (!denyRules.some((rule) => rule.test(literal)))
      throw new Error('MERGE_POLICY: two_keys pattern ' + glob + ' of ' + name + ' is not covered by a deny pattern');
  }
  return [...decoded.value];
}

export function parseMergePolicy(text: string | undefined): Map<string, MergeRule> {
  const policy = new Map<string, MergeRule>();
  if (!text) return policy;
  const decoded = decodeJsonConfigObject(text);
  if (!decoded.ok) {
    if (decoded.issues[0]?.code === 'invalid_format') throw new Error('MERGE_POLICY must be valid JSON');
    throw new Error('MERGE_POLICY must be a JSON object');
  }
  for (const [name, rule] of Object.entries(decoded.value as Record<string, Json>)) {
    if (!REPO.test(name.toLowerCase())) throw new Error('MERGE_POLICY: ' + name + ' is not owner/repository');
    const decodedDeny = decodeStringList(rule?.deny ?? []);
    if (!decodedDeny.ok || decodedDeny.value.some((glob) => !glob))
      throw new Error('MERGE_POLICY: deny of ' + name + ' must be a list of patterns');
    const deny = decodedDeny.value;
    // Optional: why a pattern needs a human, said in the comment that hands such a pull request over.
    const reasons = rule?.reasons ?? {};
    if (
      !reasons ||
      typeof reasons !== 'object' ||
      Array.isArray(reasons) ||
      Object.entries(reasons).some(
        ([pattern, reason]) => !deny.includes(pattern) || typeof reason !== 'string' || !reason.trim(),
      )
    ) {
      throw new Error('MERGE_POLICY: reasons of ' + name + ' must map patterns of its deny list to a text');
    }
    const twoKeys = parseTwoKeys(name, rule?.two_keys, deny);
    const legacyReasons = deny.map((pattern: string) => (reasons as Record<string, string>)[pattern]?.trim() || null);
    const risk = parseRiskPolicy(name, rule?.risk, { deny: [...deny], reasons: legacyReasons, twoKeys });
    policy.set(name.toLowerCase(), {
      deny: deny.map(globToRegExp),
      patterns: [...deny],
      reasons: legacyReasons,
      twoKeys: twoKeys.map(globToRegExp),
      twoKeyPatterns: twoKeys,
      ...(risk === undefined ? {} : { risk }),
    });
  }
  return policy;
}
