import { join } from 'node:path';
import { z } from 'zod';
import { decodeWith } from '../utils/decoder.ts';
import { planKey, withPrivatePlanDirectory } from './plan-intake.ts';
import { type parseReleasePlanRequest } from './plan-request.ts';
import { bindReleasePlanProposal } from './plan-selection.ts';
import { readSlot, reservePlanSlot } from './plan-slot.ts';

type Request = Extract<ReturnType<typeof parseReleasePlanRequest>, { status: 'parsed' }>['request'];
type Plan = Pick<Parameters<typeof bindReleasePlanProposal>[0], 'repository' | 'issue' | 'request'>;

// The saved request marker. The caller compares repository, issue and plan with the current request.
const decodeRequestMarker = decodeWith(
  z.looseObject({
    version: z.literal(1),
    kind: z.literal('release-plan-request'),
    repository: z.string(),
    issue: z.number(),
    plan: z.unknown().optional(),
  }),
);

// The saved proposal. Its digest and features are checked against a rebuilt binding by the caller.
export const decodeProposalRecord = decodeWith(
  z.looseObject({
    version: z.literal(1),
    baseline: z.string(),
    features: z.unknown().optional(),
    digest: z.unknown().optional(),
    sourceCommit: z.unknown().optional(),
  }),
);

// An optional source commit must be a string when present; null or a number is a mismatch, not a missing proposal.
export const decodeProposalSourceCommit = decodeWith(z.looseObject({ sourceCommit: z.string().optional() }));

export async function planRequestMatches(directory: string, plan: Plan) {
  const raw = await readSlot(join(directory, planKey(plan.repository, plan.issue) + '.request'));
  const slot = decodeRequestMarker(raw === null ? null : JSON.parse(raw));
  return (
    slot.ok &&
    slot.value.repository === plan.repository &&
    slot.value.issue === plan.issue &&
    JSON.stringify(slot.value.plan) === JSON.stringify(plan.request)
  );
}

const pathForProposal = ({ repository, issue }: Plan) => planKey(repository, issue) + '.proposal';
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

/** A trusted proposal producer supplies candidate data, never an approval or runnable job. */
export async function saveReleasePlanProposal(
  directory: string,
  plan: Plan & { baseline: string; sourceCommit?: string; features: unknown },
) {
  return withPrivatePlanDirectory(directory, async () => {
    if (!(await planRequestMatches(directory, plan))) return blocked('release_plan_request_changed');
    const bound = bindReleasePlanProposal(plan);
    if (bound.status !== 'proposed') return bound;
    const serialized = JSON.stringify({
      version: 1,
      baseline: plan.baseline,
      sourceCommit: plan.sourceCommit,
      features: bound.proposal.features,
      digest: bound.digest,
    });
    if ((await reservePlanSlot(directory, pathForProposal(plan), serialized)) === 'different')
      return blocked('release_plan_proposal_already_bound');
    return bound;
  });
}

/** Rebuild and revalidate the opaque proposal from its saved inputs, never from a comment's JSON. */
export async function readReleasePlanProposal(directory: string, repository: string, issue: number, request: Request) {
  return withPrivatePlanDirectory(directory, async () => {
    const plan = { repository, issue, request };
    if (!(await planRequestMatches(directory, plan))) return blocked('release_plan_request_changed');
    const slot = await readSlot(join(directory, pathForProposal(plan)));
    const decoded = decodeProposalRecord(slot === null ? null : JSON.parse(slot));
    if (!decoded.ok) return blocked('release_plan_proposal_missing');
    const commit = decodeProposalSourceCommit(decoded.value);
    if (!commit.ok) return blocked('release_plan_proposal_mismatch');
    const { baseline, features, digest } = decoded.value;
    const { sourceCommit } = commit.value;
    const bound = bindReleasePlanProposal({ ...plan, baseline, sourceCommit, features });
    if (bound.status !== 'proposed' || bound.digest !== digest) return blocked('release_plan_proposal_mismatch');
    return bound;
  });
}
