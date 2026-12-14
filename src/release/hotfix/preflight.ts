import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { HotfixReleaseRef } from './base.ts';
import { inspectHotfixGit } from './git.ts';

interface HotfixPreflightInput {
  holdsDirectory: string;
  // These values come from the trusted runner configuration and the independently selected request.
  origin: string;
  repository: string;
  issue: number;
  commentId: number;
  humanLogin: string;
  enabledFrom: number;
  now: number;
  evidence: {
    repository: string;
    directory: string;
    // The adapter must supply a complete current snapshot, not an issue body or arbitrary working copy.
    refsComplete: boolean;
    releases: readonly HotfixReleaseRef[];
  };
}

const blocked = (reason: string) => ({ status: 'blocked', reason }) as const;
const maxAgeMs = 5 * 60_000;
const maxBytes = 4096;

async function readHold(directory: string, repository: string): Promise<unknown> {
  const name = createHash('sha256').update(repository).digest('hex') + '.json';
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((await dir.stat()).mode & 0o077) return null;
    const file = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxBytes || info.mode & 0o077) return null;
      const data = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (bytesRead !== info.size || bytesRead > maxBytes) return null;
      return JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await file.close();
    }
  } finally {
    await dir.close();
  }
}

/** Resolve a preserved signed order offline. Results are plans, never permission to start a worker or write a ref. */
export async function planHeldHotfix(input: HotfixPreflightInput) {
  const { origin, repository, issue, commentId, humanLogin, enabledFrom, now, evidence } = input;
  if (evidence.repository !== repository || !evidence.refsComplete) return blocked('hotfix_refs_unverified');
  if (!/^https:\/\/[a-z0-9.-]+(:[1-9][0-9]{0,4})?$/.test(origin)) return blocked('hotfix_hold_unverified');
  if (
    !Number.isSafeInteger(issue) ||
    issue <= 0 ||
    !Number.isSafeInteger(commentId) ||
    commentId <= 0 ||
    !Number.isSafeInteger(enabledFrom) ||
    !Number.isSafeInteger(now) ||
    !humanLogin
  )
    return blocked('hotfix_hold_unverified');

  try {
    const raw = await readHold(input.holdsDirectory, repository);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return blocked('hotfix_hold_unverified');
    const hold = raw as Record<string, unknown>;
    if (
      hold.version !== 1 ||
      hold.kind !== 'forgejo-comment-hotfix-hold' ||
      hold.status !== 'held' ||
      hold.repository !== repository ||
      hold.issue !== issue ||
      hold.commentId !== commentId ||
      hold.author !== humanLogin.toLowerCase() ||
      typeof hold.base !== 'string' ||
      typeof hold.createdAt !== 'number' ||
      !Number.isSafeInteger(hold.createdAt) ||
      hold.createdAt <= enabledFrom ||
      hold.createdAt > now ||
      now - hold.createdAt > maxAgeMs
    )
      return blocked('hotfix_hold_unverified');

    const plan = inspectHotfixGit({
      directory: evidence.directory,
      base: hold.base,
      authorizedHuman: true,
      refsComplete: evidence.refsComplete,
      releases: evidence.releases,
    });
    if (plan.status !== 'planned') return plan;
    return { ...plan, origin, repository, issue, commentId, authorizedBy: hold.author } as const;
  } catch {
    return blocked('hotfix_hold_unverified');
  }
}
