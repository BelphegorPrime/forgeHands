import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { isDry } from '../dry.ts';
import type { ReleasePlanReview } from '../types/contracts.ts';
import type { Forge, Issue } from '../types/forge.ts';
import type { DirectConfig, Job } from '../types.ts';
import { decodeWith } from '../utils/decoder.ts';
import { plannedReleaseMarker, planReviewMarker } from '../utils/markers.ts';
import { asRecord } from '../utils/records.ts';
import { planKey, withPrivatePlanDirectory } from './plan-intake.ts';
import { readReleasePlanProposal } from './plan-proposal-store.ts';
import { parseReleasePlanRequest, proposedReleaseVersion } from './plan-request.ts';
import { readSlot, reservePlanSlot } from './plan-slot.ts';

// The review shape is in the shared contracts; re-exported for the importers.
export type { ReleasePlanReview } from '../types/contracts.ts';

const sha = (s: unknown): s is string => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const idPattern = /^f(?:[1-9]|1\d|20)$/;
const positiveNumber = z.int().positive();

// The saved selection: version, the proposal digest, then the feature ids. The caller checks the digest value and the ids against the proposal.
export const decodeSelectionEnvelope = (digest: string) =>
  decodeWith(z.tuple([z.literal(1), z.literal(digest), z.unknown()]));
export const decodeSelectedIds = (featureIds: ReadonlySet<string>, count: number) =>
  decodeWith(
    z
      .array(z.string().regex(idPattern))
      .min(1)
      .max(count)
      .refine((ids) => new Set(ids).size === ids.length, 'duplicate')
      .refine((ids) => ids.every((id) => featureIds.has(id)), 'unknown'),
  );
// A saved child receipt: [version, digest, feature id, milestone]. Its number is decoded separately.
export const decodeChildAttempt = (digest: string, id: string) =>
  decodeWith(z.tuple([z.literal(1), z.literal(digest), z.literal(id), positiveNumber]));
export const decodeCompletedTicket = (digest: string) =>
  decodeWith(z.looseObject({ digest: z.literal(digest), number: positiveNumber }));
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
// The release and hotfix flow is Forgejo-only (FORGEJO_RELEASE_*): it reads Forgejo's own statuses and reviews, so it checks the forge by name.
function enabled(config: DirectConfig, repository: string) {
  return (
    config.forge === 'forgejo' &&
    config.releasePlanFrom != null &&
    !isDry(config, repository) &&
    config.allowedRepos.has(repository) &&
    [...config.releaseRepos.keys()].some((name) => name.toLowerCase() === repository)
  );
}

async function approvedSelection(directory: string, repository: string, parent: Issue, proposeNextMajor: boolean) {
  const key = planKey(repository, parent.number);
  const marker = await readSlot(join(directory, key + '.request'));
  if (marker === null) return { status: 'ordinary' } as const;
  const parsed = typeof parent.body === 'string' && parseReleasePlanRequest(parent.body);
  if (!parsed || parsed.status !== 'parsed') return blocked('release_plan_request_changed');
  const bound = await readReleasePlanProposal(directory, repository, parent.number, parsed.request);
  if (bound.status === 'blocked') return bound;
  return withPrivatePlanDirectory(directory, async () => {
    const envelope = decodeSelectionEnvelope(bound.digest)(
      JSON.parse((await readSlot(join(directory, key))) ?? 'null'),
    );
    if (!envelope.ok) return blocked('release_plan_selection_not_found');
    const selection = envelope.value;
    const featureIds = new Set(bound.proposal.features.map((f) => f.id));
    const ids = decodeSelectedIds(featureIds, bound.proposal.features.length)(selection[2]);
    if (!ids.ok) return blocked('release_plan_selection_invalid');
    const children: number[] = [];
    let milestone: number | null = null;
    for (const id of ids.value) {
      const prefix = join(directory, key + '.' + id);
      const n = JSON.parse((await readSlot(prefix + '.issue')) ?? 'null');
      const attempt = decodeChildAttempt(bound.digest, id)(JSON.parse((await readSlot(prefix + '.attempt')) ?? 'null'));
      if (
        !positive(n) ||
        n === parent.number ||
        children.includes(n) ||
        !attempt.ok ||
        (milestone !== null && milestone !== attempt.value[3])
      )
        return blocked('release_plan_children_unconfirmed');
      milestone = attempt.value[3];
      children.push(n);
    }
    // The version comes from the selected features, so the release ticket cannot disagree with the selection that made its milestone.
    const breaking = ids.value.some((id) => bound.proposal.features.find((f) => f.id === id)?.breaking === true);
    const version = proposedReleaseVersion(bound.proposal.baseline, parsed.request.version, breaking, proposeNextMajor);
    if (version.status === 'blocked') return blocked(version.reason);
    return {
      status: 'selected',
      children,
      milestone,
      digest: bound.digest,
      request: parsed.request,
      version: version.version,
      majorProposed: version.status === 'major_proposed',
    } as const;
  });
}

async function verifyClosedSelection(forge: Forge, repository: string, parent: number, children: readonly number[]) {
  const dependencies = await forge.dependencies(repository, parent);
  if (
    !Array.isArray(dependencies) ||
    !dependencies.length ||
    dependencies.length > 100 ||
    dependencies.some((entry) => entry?.state !== 'closed' || !positive(entry.number))
  )
    return null;
  const local = dependencies.filter((entry) => entry.dependencyRepository === repository);
  for (const number of children) {
    if (local.filter((entry) => entry.number === number).length !== 1) return null;
  }
  return local.map(({ number, title }) => ({
    number,
    title: typeof title === 'string' ? title.slice(0, 200) : '',
  }));
}

export async function prepareReleasePlanReview(config: DirectConfig, forge: Forge, repository: string, parent: Issue) {
  const repo = repository.toLowerCase();
  if (!enabled(config, repo)) return { status: 'ordinary' } as const;
  const directory = config.dataFile + '.release-plans';
  const selected = await approvedSelection(directory, repo, parent, config.releaseBreakingMajorProposal === true);
  if (selected.status !== 'selected') return selected;
  if (parent.state !== 'open' || parent.pull_request != null) return blocked('release_plan_parent_unverified');
  if (
    !Array.isArray(parent.labels) ||
    parent.labels.some((label) => !label?.name || label.name === config.blockedLabel || label.name === config.holdLabel)
  )
    return blocked('release_plan_parent_held');
  const children = await verifyClosedSelection(forge, repo, parent.number, selected.children);
  if (!children) return blocked('release_plan_children_not_closed');
  const branch = (await forge.getRepository?.(repo))?.default_branch;
  if (!branch?.trim()) return blocked('release_plan_default_branch_unknown');
  const head = await forge.branchTip(repo, branch);
  return sha(head)
    ? ({
        status: 'prepared',
        branch,
        head,
        children,
        binding: { digest: selected.digest, nonce: randomUUID() },
      } as const)
    : blocked('release_plan_review_head_unknown');
}

export function releasePlanReviewMarker(binding: ReleasePlanReview, head: string) {
  if (!sha(head) || !digest(binding.digest) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(binding.nonce))
    return null;
  return planReviewMarker.format(binding.digest, head, binding.nonce);
}

export async function completeReleasePlanReview(config: DirectConfig, forge: Forge, job: Job, now: number) {
  const event = job.event;
  const repository = event.repository.full_name.toLowerCase();
  const issue = event.issue.number;
  const review = event.epic?.release_plan_review;
  const head = event.epic?.head_sha;
  const branch = event.repository.default_branch;
  if (
    !review ||
    !head ||
    !branch ||
    !enabled(config, repository) ||
    event.source !== 'forgejo' ||
    event.type !== 'epic.done' ||
    config.routes.get(job.label)?.kind !== 'epic_done' ||
    job.status !== 'done' ||
    job.result !== 'finished' ||
    !job.conversation_id ||
    !job.started ||
    !job.finished ||
    job.finished < job.started
  )
    return { status: 'ignored' } as const;
  const marker = releasePlanReviewMarker(review, head);
  if (!marker) return blocked('release_plan_review_binding_invalid');
  const directory = config.dataFile + '.release-plans';
  const parent = await forge.getIssue(repository, issue);
  const closedAt = Date.parse(parent?.closed_at ?? '');
  // Forgejo timestamps have second precision; still require a closure inside this review's own time window.
  if (
    parent?.number !== issue ||
    parent.state !== 'closed' ||
    parent.pull_request != null ||
    !Number.isFinite(closedAt) ||
    closedAt < Math.floor(job.started / 1000) * 1000 ||
    closedAt > now
  )
    return blocked('release_plan_parent_not_review_closed');

  const selected = await approvedSelection(directory, repository, parent, config.releaseBreakingMajorProposal === true);
  if (selected.status !== 'selected' || selected.digest !== review.digest)
    return blocked('release_plan_review_selection_changed');
  if (!(await verifyClosedSelection(forge, repository, issue, selected.children)))
    return blocked('release_plan_children_not_closed');
  const actor = (await forge.agentLogin?.())?.toLowerCase();
  if (!actor) return blocked('release_plan_reviewer_unverified');
  const comments = await forge.listComments(repository, issue, 50, 'issue');
  if (!Array.isArray(comments)) return blocked('release_plan_review_unverified');
  const reviews = comments.filter((item) => {
    const stamp = Date.parse(item?.created_at ?? '');
    const lines = typeof item?.body === 'string' && item.body.length <= 24_000 ? item.body.split(/\r?\n/) : [];
    return (
      positive(item?.id) &&
      item?.user?.login?.toLowerCase() === actor &&
      Number.isFinite(stamp) &&
      stamp >= Math.floor(job.started! / 1000) * 1000 &&
      stamp <= closedAt &&
      lines[0] === '## Verdict: OK' &&
      lines.filter((line) => line === marker).length === 1 &&
      lines.some((line) => line.trim().length > 15 && line !== marker && line !== '## Verdict: OK') &&
      !lines.some((line) => /^\s*#{1,6}\s+(?:Verdict: NOT OK|Not met)\b/i.test(line))
    );
  });
  if (reviews.length !== 1) return blocked('release_plan_review_unverified');
  if (
    (await forge.getRepository?.(repository))?.default_branch !== branch ||
    (await forge.branchTip(repository, branch)) !== head
  )
    return blocked('release_plan_review_head_changed');
  if (!forge.createIssue) return blocked('release_plan_ticket_api_unavailable');

  const key = planKey(repository, issue) + '.release-ticket';
  const hint = plannedReleaseMarker.format(selected.digest);
  const title = 'Release ' + selected.version;
  const body = [
    'Release plan #' + issue + '.',
    '',
    'Type: stable',
    'Version: ' +
      selected.version +
      (selected.majorProposed ? ' (major proposed: a selected feature is breaking)' : ''),
    'Reviewed commit: `' + head + '`',
    'Delivered features: ' + selected.children.map((number) => '#' + number).join(', '),
    '',
    'This ticket is a proposal only. No release has been started, tagged or published. A separate authorized release command and the existing publication gates still apply.',
    '',
    hint,
  ].join('\n');
  return withPrivatePlanDirectory(directory, async () => {
    const recorded = await readSlot(join(directory, key + '.done'));
    if (recorded !== null) {
      const row = decodeCompletedTicket(selected.digest)(JSON.parse(recorded));
      return row.ok
        ? ({ status: 'already_created', number: row.value.number } as const)
        : blocked('release_plan_ticket_receipt_mismatch');
    }
    const matches = (entry: Issue | null | undefined) =>
      entry &&
      positive(entry.number) &&
      entry.number !== issue &&
      entry.state === 'open' &&
      entry.title === title &&
      entry.body === body &&
      entry.pull_request == null &&
      Array.isArray(entry.labels) &&
      entry.labels.length === 0;
    const reservation = await reservePlanSlot(directory, key + '.attempt', selected.digest);
    if (reservation === 'different') return blocked('release_plan_ticket_receipt_mismatch');
    let result: Issue | null | undefined;
    if (reservation === 'won') {
      // No dispatch labels: this is an inert suggestion, even though its title says Release.
      result = await forge.createIssue!(repository, title, body).catch(() => null);
    }
    if (!matches(result)) {
      // A lost response may have created the ticket. Verify the exact text AND the authoritative Forgejo actor.
      const issues = await forge.listIssues?.(repository, { state: 'open', limit: 50, page: 1 });
      const candidates = Array.isArray(issues)
        ? issues.filter((entry) => {
            const owner = asRecord(asRecord(entry).user).login;
            return matches(entry) && typeof owner === 'string' && owner.toLowerCase() === actor;
          })
        : [];
      if (candidates.length !== 1) return blocked('release_plan_ticket_write_unconfirmed');
      result = candidates[0];
    }
    if (!result) return blocked('release_plan_ticket_write_unconfirmed');
    if (
      (await reservePlanSlot(
        directory,
        key + '.done',
        JSON.stringify({ digest: selected.digest, number: result.number }),
      )) === 'different'
    )
      return blocked('release_plan_ticket_receipt_mismatch');
    return { status: 'created', number: result.number } as const;
  });
}
