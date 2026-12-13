import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const maxAgeMs = 5 * 60_000;
const maxRecordBytes = 4096;

export function parseCommentTime(value: unknown): number | null {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    return null;
  const local = new Date(value.slice(0, 19) + 'Z');
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) &&
    Number.isFinite(local.getTime()) &&
    local.toISOString().slice(0, 19) === value.slice(0, 19)
    ? timestamp
    : null;
}

export function freshHeldComment(value: unknown, from: number, now: number): number | null {
  const created = parseCommentTime(value);
  return created !== null && created > from && created <= now && now - created <= maxAgeMs ? created : null;
}

interface CommentIdentity {
  repository: string;
  issue: number;
  commentId: number;
  author: string;
  createdAt: number;
}

/**
 * Store one immutable intent per repository. This distinct format is not a JobStore row,
 * so no retry, reload, or route change can turn it into executable work.
 */
export async function holdReleaseIntent(
  directory: string,
  identity: CommentIdentity,
): Promise<'held' | 'already_held' | 'repository_has_hold'> {
  return holdIntent(directory, identity);
}

export async function holdHotfixIntent(directory: string, identity: CommentIdentity, base: string) {
  return holdIntent(directory, identity, base);
}

async function holdIntent(directory: string, identity: CommentIdentity, hotfixBase?: string) {
  const { repository, issue, commentId, author, createdAt } = identity;
  const body =
    JSON.stringify({
      version: 1,
      kind: hotfixBase === undefined ? 'forgejo-comment-release-hold' : 'forgejo-comment-hotfix-hold',
      status: 'held',
      repository,
      issue,
      commentId,
      author,
      createdAt,
      ...(hotfixBase === undefined ? {} : { base: hotfixBase }),
    }) + '\n';
  if (Buffer.byteLength(body) > maxRecordBytes) throw new Error('release hold too large');
  const slot = join(directory, createHash('sha256').update(repository).digest('hex') + '.json');
  const temp = join(directory, '.' + randomUUID() + '.tmp');
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((await dir.stat()).mode & 0o077) throw new Error('release hold directory is not private');
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(body);
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        await link(temp, slot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const previous = await open(slot, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await previous.stat();
          if (!info.isFile() || info.size > maxRecordBytes) throw new Error('invalid release hold');
          if ((await previous.readFile('utf8')) !== body) return 'repository_has_hold';
        } finally {
          await previous.close();
        }
        await dir.sync();
        return 'already_held';
      }
      await dir.sync();
      return 'held';
    } finally {
      // Only a linked slot counts as an intent; an abandoned temp file can never be executed.
      await unlink(temp).catch(() => undefined);
    }
  } finally {
    await dir.close();
  }
}
