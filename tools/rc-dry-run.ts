import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { renderTag } from '../src/release/semver.ts';
import { resolveReleaseVersion } from '../src/release/version.ts';

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const present = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim();
const sha = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) && /[1-9a-f]/.test(value);
const digest = (value: unknown): value is string => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(present);
const reject = (reason: string) => ({ status: 'blocked', reason }) as const;
const checkKey = (publisher: string, name: string) => JSON.stringify([publisher, name]);

// This evaluator has no runtime admission capability. The operator supplies snapshots independently of the candidate.
function evaluate(input: unknown) {
  const request = record(input);
  const policy = record(request?.policy);
  const candidate = record(request?.candidate);
  const observed = record(request?.observed);
  if (!policy || !candidate || !observed) return reject('invalid_input');

  const { repository, defaultBranch, revision, tagPattern, prereleaseIdentifier, requiredChecks } = policy;
  if (
    !present(repository) ||
    !/^[^/\s]+\/[^/\s]+$/.test(repository) ||
    !present(defaultBranch) ||
    !present(revision) ||
    !present(tagPattern) ||
    !present(prereleaseIdentifier) ||
    !Array.isArray(requiredChecks) ||
    requiredChecks.length === 0
  )
    return reject('invalid_policy');
  const required = new Set<string>();
  for (const raw of requiredChecks) {
    const check = record(raw);
    if (!present(check?.publisher) || !present(check?.name)) return reject('invalid_policy');
    const key = checkKey(check.publisher, check.name);
    if (required.has(key)) return reject('invalid_policy');
    required.add(key);
  }

  if (candidate.repository !== repository || observed.repository !== repository)
    return reject('repository_not_opted_in');
  if (observed.defaultBranch !== defaultBranch || candidate.policyRevision !== revision)
    return reject('policy_changed');

  const source = candidate.sourceSha;
  if (!sha(source) || !sha(observed.headSha) || source !== observed.headSha) return reject('stale_head');

  if (observed.checksComplete !== true || !Array.isArray(observed.checks)) return reject('incomplete_checks');
  const green = new Set<string>();
  for (const raw of observed.checks) {
    const check = record(raw);
    if (!check || !present(check.publisher) || !present(check.name) || !sha(check.headSha))
      return reject('incomplete_checks');
    const key = checkKey(check.publisher, check.name);
    if (!required.has(key) || check.headSha !== source) continue;
    if (check.conclusion !== 'success') return reject('checks_not_green');
    green.add(key);
  }
  if (green.size !== required.size) return reject('checks_not_green');

  const artifact = record(observed.artifact);
  if (!artifact || artifact.headSha !== source || !digest(artifact.digest)) return reject('unverified_artifact');

  if (observed.tagsComplete !== true || !strings(observed.tags)) return reject('incomplete_tags');
  const result = resolveReleaseVersion({
    title: 'release rc',
    body: '',
    tags: observed.tags,
    tagPattern,
    prereleaseIdentifier,
  });
  if (!result.ok) return reject('version_unavailable');
  const previousTag = result.previous === null ? null : renderTag(tagPattern, result.previous);
  if (candidate.previousTag !== previousTag) return reject('stale_tags');

  // The key describes the candidate, not an attempt or a clock time. Read-only retries can compare it after restarts.
  const key = createHash('sha256')
    .update(JSON.stringify([repository, defaultBranch, revision, source, previousTag, result.tag, artifact.digest]))
    .digest('hex');
  if (!strings(observed.recordedPlanKeys) || !strings(observed.activeReleaseRepos)) return reject('incomplete_history');
  if (observed.recordedPlanKeys.includes(key)) return { status: 'already_planned', key } as const;
  if (observed.activeReleaseRepos.some((value) => value.toLowerCase() === repository.toLowerCase()))
    return reject('release_active');

  return {
    status: 'planned',
    key,
    repository,
    sourceSha: source,
    policyRevision: revision,
    previousTag,
    version: result.version,
    tag: result.tag,
    artifactDigest: artifact.digest,
  } as const;
}

let result: ReturnType<typeof evaluate>;
try {
  result = evaluate(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  result = reject('invalid_input');
}
process.stdout.write(JSON.stringify(result) + '\n');
if (result.status === 'blocked') process.exitCode = 1;
