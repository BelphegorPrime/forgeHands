import { createHash } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import { withPrivatePlanDirectory } from './plan-intake.ts';
import { readSlot, reservePlanSlot } from './plan-slot.ts';

type PreparationIdentity = Readonly<{
  repository: string;
  issue: number;
  actor: string;
  deliveryId: string;
  source: string;
  baseline: string;
  version: string;
  changesDigest: string;
  scope?: string;
}>;

type LaunchResult = { status: 'started'; conversationId: string } | { status: 'invalid_input' | 'unconfirmed' };

const sha = (value: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const conversationId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const digest = (data: string) => createHash('sha256').update(data).digest('hex');
const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;

/**
 * Durable start seam for a separately isolated proposal worker; not a scheduler route.
 * The active release job owns the repository slot independently. This file binds one
 * attempt to its human delivery. An ambiguous remote start never permits a second POST.
 */
export async function beginReleasePreparation(
  directory: string,
  identity: PreparationIdentity,
  revalidate: () => Promise<boolean>,
  launch: (attemptId: string) => Promise<LaunchResult>,
) {
  const { repository, issue, actor, deliveryId, source, baseline, version, changesDigest, scope } = identity;
  if (
    !isAbsolute(directory) ||
    normalize(directory) !== directory ||
    !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+$/.test(repository) ||
    repository.length > 255 ||
    repository.split('/').some((part) => part === '.' || part === '..') ||
    !Number.isSafeInteger(issue) ||
    issue < 1 ||
    !/^[a-z0-9_][a-z0-9_.-]{0,62}$/.test(actor) ||
    !/^[a-zA-Z0-9_.:-]{1,160}$/.test(deliveryId) ||
    !sha(source) ||
    !sha(baseline) ||
    baseline === source ||
    !/^[a-f0-9]{64}$/.test(changesDigest) ||
    (scope !== undefined && !/^[a-f0-9]{64}$/.test(scope)) ||
    !/^[0-9A-Za-z.+-]{1,100}$/.test(version)
  )
    return blocked('release_preparation_identity_invalid');

  const attemptKey = digest(JSON.stringify([repository, issue, actor, deliveryId]));
  const attemptId =
    attemptKey.slice(0, 8) +
    '-' +
    attemptKey.slice(8, 12) +
    '-4' +
    attemptKey.slice(13, 16) +
    '-8' +
    attemptKey.slice(17, 20) +
    '-' +
    attemptKey.slice(20, 32);
  // Store neither ticket text, bearer credentials nor delivery IDs in the receipt.
  const binding = digest(
    JSON.stringify([attemptKey, source, baseline, version, changesDigest, ...(scope ? [scope] : [])]),
  );
  const attempt = 'preparation-' + attemptKey;
  try {
    return await withPrivatePlanDirectory(directory, async () => {
      if (!(await revalidate())) return blocked('release_preparation_stale');
      const prior = await readSlot(join(directory, attempt + '.session'));
      if (prior !== null) {
        const saved: unknown = JSON.parse(prior);
        if (!Array.isArray(saved) || saved.length !== 2 || saved[0] !== binding || !conversationId(saved[1]))
          return blocked('release_preparation_receipt_mismatch');
        return { status: 'started', conversationId: saved[1], reused: true } as const;
      }
      if ((await reservePlanSlot(directory, attempt + '.attempt', binding)) !== 'won')
        return blocked('release_preparation_start_unconfirmed');
      if (!(await revalidate())) return blocked('release_preparation_stale');
      const outcome = await launch(attemptId);
      if (outcome.status !== 'started' || !conversationId(outcome.conversationId))
        return blocked('release_preparation_start_unconfirmed');
      if (
        (await reservePlanSlot(directory, attempt + '.session', JSON.stringify([binding, outcome.conversationId]))) !==
        'won'
      )
        return blocked('release_preparation_receipt_mismatch');
      return { status: 'started', conversationId: outcome.conversationId, reused: false } as const;
    });
  } catch {
    return blocked('release_preparation_unavailable');
  }
}
