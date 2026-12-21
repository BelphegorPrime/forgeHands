import { createHash } from 'node:crypto';
import { decodeRecord } from '../utils/decoder.ts';
import { checkReleasePlanVersion, type parseReleasePlanRequest, proposedReleaseVersion } from './plan-request.ts';

type PlanRequest = Extract<ReturnType<typeof parseReleasePlanRequest>, { status: 'parsed' }>['request'];
type Feature = { id: string; title: string; reason: string; size: 'S' | 'M' | 'L'; breaking: boolean };
const block = (reason: string) => ({ status: 'blocked', reason }) as const;
const safeText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= limit &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f\u2028\u2029]/.test(value);
const repoPattern = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const digestOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Bound, side-effect-free proposal derived from a planner result; cannot select anything. */
export function bindReleasePlanProposal(input: {
  repository: string;
  issue: number;
  request: PlanRequest;
  baseline: string;
  sourceCommit?: string;
  features: unknown;
}) {
  const { repository, issue, request, baseline, sourceCommit } = input;
  if (
    !repoPattern.test(repository) ||
    !positive(issue) ||
    (sourceCommit !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceCommit)) ||
    !Number.isInteger(request.maxFeatures) ||
    request.maxFeatures < 1 ||
    request.maxFeatures > 20 ||
    checkReleasePlanVersion(baseline, request.version, false).status !== 'matched' ||
    !Array.isArray(input.features) ||
    input.features.length === 0 ||
    input.features.length > request.maxFeatures
  )
    return block('invalid_release_plan_proposal');
  const features: Feature[] = [];
  const titles = new Set<string>();
  for (const raw of input.features) {
    const row = decodeRecord(raw);
    if (!row.ok) return block('invalid_release_plan_feature');
    const { title, reason, size, breaking } = row.value;
    if (
      !safeText(title, 120) ||
      !safeText(reason, 400) ||
      (size !== 'S' && size !== 'M' && size !== 'L') ||
      typeof breaking !== 'boolean' ||
      titles.has(title.normalize('NFKC').toLowerCase())
    )
      return block('invalid_release_plan_feature');
    titles.add(title.normalize('NFKC').toLowerCase());
    features.push({ id: 'f' + (features.length + 1), title, reason, size, breaking });
  }
  const normalized = {
    version: request.version,
    theme: request.theme,
    maxFeatures: request.maxFeatures,
    offLimits: request.offLimits,
    breakingAllowed: request.breakingAllowed,
    targetDate: request.targetDate ?? null,
  };
  const proposal = {
    repository,
    issue,
    baseline,
    ...(sourceCommit ? { sourceCommit } : {}),
    request: normalized,
    features,
  };
  return { status: 'proposed', proposal, digest: digestOf(proposal) } as const;
}

type Bound = Extract<ReturnType<typeof bindReleasePlanProposal>, { status: 'proposed' }>;

/** Only for a caller that has already verified the human identity and new signed comment.
 * Bind the explicit selection to the stored proposal, not mutable issue text or checkbox edits.
 */
export function selectReleasePlanFeatures(
  bound: Bound,
  event: { repository: string; issue: number; body: string },
  proposeNextMajor: boolean,
) {
  const { proposal, digest } = bound;
  if (event.repository !== proposal.repository || event.issue !== proposal.issue || digestOf(proposal) !== digest)
    return block('release_plan_proposal_mismatch');
  const match = /^\/forgehands plan select ([a-f0-9]{64}) ((?:f[1-9]\d?)(?:,f[1-9]\d?)*)$/.exec(event.body);
  if (!match || match[0] !== event.body || match[1] !== digest || event.body.length > 200)
    return block('release_plan_selection_not_bound');
  const ids = new Set(match[2].split(','));
  const selected = proposal.features.filter((feature) => ids.has(feature.id));
  if (ids.size !== match[2].split(',').length || selected.length !== ids.size)
    return block('release_plan_selection_unknown_feature');
  const breaking = selected.some((feature) => feature.breaking);
  if (breaking && !proposal.request.breakingAllowed) return block('release_plan_selection_breaking_not_allowed');
  // A breaking selection on a minor target proposes the next major; the milestone and the release ticket carry that version.
  const version = proposedReleaseVersion(proposal.baseline, proposal.request.version, breaking, proposeNextMajor);
  if (version.status === 'blocked') return version;
  return {
    status: 'selected',
    selected,
    version: version.version,
    majorProposed: version.status === 'major_proposed',
  } as const;
}
