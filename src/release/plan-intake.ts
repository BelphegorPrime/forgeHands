import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { Issue } from '../types/forge.ts';
import { decodeRecord } from '../utils/decoder.ts';
import { parseReleasePlanRequest } from './plan-request.ts';
import { readSlot, reservePlanSlot } from './plan-slot.ts';

export const proposeReleasePlan = '/forgehands plan propose';

type PlanIdentity = {
  repository: string;
  issue: number;
  commentId: number;
  author: string;
  createdAt: number;
};

export function planKey(repository: string, issue: number) {
  return createHash('sha256')
    .update(JSON.stringify([repository, issue]))
    .digest('hex');
}

export async function withPrivatePlanDirectory<T>(directory: string, work: () => Promise<T>): Promise<T> {
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((await dir.stat()).mode & 0o077) throw new Error('release plan directory is not private');
    return await work();
  } finally {
    await dir.close();
  }
}

/** Store only the current validated human request, never a JobStore entry. */
export async function recordReleasePlanRequest(
  directory: string,
  identity: PlanIdentity,
  readIssue: (repository: string, issue: number) => Promise<Issue>,
) {
  const { repository, issue } = identity;
  if (!/^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/.test(repository))
    return { status: 'invalid_release_plan_repository' } as const;
  return withPrivatePlanDirectory(directory, async () => {
    const current = await readIssue(repository, issue);
    if (current?.number !== issue || current.state !== 'open' || current.pull_request != null || !current.body)
      return { status: 'release_plan_parent_unverified' } as const;
    const parsed = parseReleasePlanRequest(current.body);
    if (parsed.status !== 'parsed') return { status: parsed.reason } as const;

    const slot = planKey(repository, issue) + '.request';
    const record = JSON.stringify({ version: 1, kind: 'release-plan-request', ...identity, plan: parsed.request });
    const result = await reservePlanSlot(directory, slot, record);
    if (result === 'different') {
      const current = await readSlot(join(directory, slot));
      const saved = decodeRecord(current === null ? null : JSON.parse(current));
      // A fresh authorized comment may retry a failed model call, but can never alter already pinned fields.
      if (
        saved.ok &&
        saved.value.version === 1 &&
        saved.value.kind === 'release-plan-request' &&
        saved.value.repository === repository &&
        saved.value.issue === issue &&
        JSON.stringify(saved.value.plan) === JSON.stringify(parsed.request)
      )
        return { status: 'duplicate' } as const;
    }
    return {
      status: result === 'won' ? 'recorded' : result === 'seen' ? 'duplicate' : 'request_already_bound',
    } as const;
  });
}
