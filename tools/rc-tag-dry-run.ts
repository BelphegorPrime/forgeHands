import { readFileSync } from 'node:fs';
import { matchTag } from '../src/release/semver.ts';
import { decodeRecord } from '../src/utils/decoder.ts';

const record = (value: unknown) => {
  const decoded = decodeRecord(value);
  return decoded.ok ? decoded.value : null;
};
const sha = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && /[1-9a-f]/.test(value);
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

// Rehearsal only. All observations and the approved release PR identity come from the caller.
function evaluate(value: unknown) {
  const input = record(value);
  const approved = record(input?.approved);
  const observed = record(input?.observed);
  if (!approved || !observed) return blocked('invalid_input');

  const { repository, tag, tagPattern, pullRequest, headSha, mergeSha } = approved;
  if (
    typeof repository !== 'string' ||
    !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository) ||
    typeof tag !== 'string' ||
    !/^[a-z0-9_][a-z0-9_.-]{0,127}$/i.test(tag) ||
    tag.endsWith('.') ||
    tag.includes('..') ||
    typeof tagPattern !== 'string' ||
    !matchTag(tag, tagPattern)?.prerelease.length ||
    typeof pullRequest !== 'number' ||
    !Number.isSafeInteger(pullRequest) ||
    pullRequest <= 0 ||
    !sha(headSha) ||
    !sha(mergeSha)
  )
    return blocked('invalid_approval');

  if (
    observed.repository !== repository ||
    observed.pullRequest !== pullRequest ||
    observed.headSha !== headSha ||
    observed.mergeSha !== mergeSha ||
    observed.merged !== true
  )
    return blocked('merge_not_verified');

  const ci = record(observed.ci);
  if (ci?.commitSha !== mergeSha || ci?.requiredChecksGreen !== true) return blocked('merge_ci_not_green');

  const existing = record(observed.tag);
  if (existing?.name !== tag) return blocked('tag_state_unknown');
  if (existing.state === 'absent') {
    if (existing.commitSha !== undefined) return blocked('tag_state_unknown');
    return { status: 'would_tag', repository, tag, commitSha: mergeSha } as const;
  }
  if (existing.state !== 'present' || !sha(existing.commitSha)) return blocked('tag_state_unknown');
  if (existing.commitSha !== mergeSha) return blocked('tag_conflict');
  return { status: 'already_tagged', repository, tag, commitSha: mergeSha } as const;
}

let result: ReturnType<typeof evaluate>;
try {
  result = process.argv.length === 2 ? evaluate(JSON.parse(readFileSync(0, 'utf8'))) : blocked('invalid_arguments');
} catch {
  result = blocked('invalid_input');
}
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status === 'blocked') process.exitCode = 1;
