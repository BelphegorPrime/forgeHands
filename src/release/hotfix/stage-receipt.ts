import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { decodeRecord } from '../../utils/decoder.ts';
import { type HotfixWorkerBinding, readHotfixWorker } from './worker.ts';

const maxBytes = 4096;
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const oid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s) && /[1-9a-f]/.test(s);
const validRepo = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.-]*$/;

export type HotfixStageReceipt = {
  kind: 'forgehands-hotfix-stage';
  version: 1;
  binding: HotfixWorkerBinding;
  pullNumber: number;
  publishedBaseSha: string;
  fixSha: string;
  reviewedSha: string;
};

function slot(directory: string, repository: string, pr: number) {
  if (!isAbsolute(directory) || !validRepo.test(repository) || !positive(pr))
    throw new Error('invalid hotfix stage slot');
  return join(
    directory,
    createHash('sha256')
      .update(JSON.stringify([repository, pr]))
      .digest('hex') + '.json',
  );
}

function parseReceipt(value: string, repository: string, pullNumber: number): HotfixStageReceipt | null {
  const decoded = decodeRecord(JSON.parse(value));
  if (!decoded.ok) return null;
  const row = decoded.value;
  const binding = readHotfixWorker(row.binding);
  const { publishedBaseSha, fixSha, reviewedSha } = row;
  if (
    row.kind !== 'forgehands-hotfix-stage' ||
    row.version !== 1 ||
    row.pullNumber !== pullNumber ||
    binding?.repository !== repository ||
    !oid(publishedBaseSha) ||
    !oid(fixSha) ||
    !oid(reviewedSha) ||
    fixSha === reviewedSha
  )
    return null;
  return { kind: 'forgehands-hotfix-stage', version: 1, binding, pullNumber, publishedBaseSha, fixSha, reviewedSha };
}

/** Accept only the minimal canonical projection in a protected cross-runner dispatch. */
export function decodeHotfixStageDispatch(value: string, digest: string): HotfixStageReceipt | null {
  if (
    typeof value !== 'string' ||
    Buffer.byteLength(value) > maxBytes ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    createHash('sha256').update(value).digest('hex') !== digest
  )
    return null;
  try {
    const row = decodeRecord(JSON.parse(value));
    if (!row.ok || typeof row.value.pullNumber !== 'number' || !positive(row.value.pullNumber)) return null;
    // The repository is the one the receipt's own binding names (readHotfixWorker validates it), not a constant.
    const repository = readHotfixWorker(row.value.binding)?.repository;
    if (!repository) return null;
    const canonical = parseReceipt(value, repository, row.value.pullNumber);
    if (!canonical || JSON.stringify(canonical) !== value) return null;
    return canonical;
  } catch {
    return null;
  }
}

export function encodeHotfixStageDispatch(receipt: HotfixStageReceipt) {
  const value = JSON.stringify(receipt);
  const digest = createHash('sha256').update(value).digest('hex');
  return decodeHotfixStageDispatch(value, digest) ? { receipt: value, receipt_digest: digest } : null;
}

async function privateDir(directory: string) {
  const dir = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if ((await dir.stat()).mode & 0o077) throw new Error('not private');
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function readFile(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.mode & 0o077 || stat.size > maxBytes) throw new Error('invalid hotfix stage receipt');
    const data = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size || bytesRead > maxBytes) throw new Error('invalid hotfix stage receipt');
    return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** Local trusted runner only. No job ledger, agent result, tokens, or mutable PR contents cross this boundary. */
export async function readHotfixStageReceipt(directory: string, repository: string, pullNumber: number) {
  try {
    const file = slot(directory, repository, pullNumber);
    const dir = await privateDir(directory);
    try {
      return parseReceipt(await readFile(file), repository, pullNumber);
    } finally {
      await dir.close();
    }
  } catch {
    return null;
  }
}

/** Caller writes only after the staging ref and native PR have been independently read back. */
export async function writeHotfixStageReceipt(
  directory: string,
  evidence: Omit<HotfixStageReceipt, 'kind' | 'version'>,
): Promise<boolean> {
  const { repository } = evidence.binding;
  try {
    const file = slot(directory, repository, evidence.pullNumber);
    const canonical = parseReceipt(
      JSON.stringify({ ...evidence, kind: 'forgehands-hotfix-stage', version: 1 }),
      repository,
      evidence.pullNumber,
    );
    if (!canonical) return false;
    const text = JSON.stringify(canonical) + '\n';
    if (Buffer.byteLength(text) > maxBytes) return false;
    const dir = await privateDir(directory);
    const temp = join(directory, '.' + randomUUID() + '.tmp');
    try {
      const out = await open(temp, 'wx', 0o600);
      try {
        await out.writeFile(text);
        await out.sync();
      } finally {
        await out.close();
      }
      try {
        await link(temp, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || (await readFile(file)) !== text) return false;
      }
      await dir.sync();
      return true;
    } finally {
      await unlink(temp).catch(() => undefined);
      await dir.close();
    }
  } catch {
    return false;
  }
}

/** One durable submit attempt per staged PR. A crash or uncertain reply never reopens the slot. */
export async function claimHotfixStageDispatch(
  directory: string,
  receipt: HotfixStageReceipt,
  digest: string,
): Promise<'claimed' | 'previous' | 'blocked'> {
  try {
    if (encodeHotfixStageDispatch(receipt)?.receipt_digest !== digest) return 'blocked';
    const file = slot(directory, receipt.binding.repository, receipt.pullNumber) + '.dispatch';
    const dir = await privateDir(directory);
    try {
      const temp = join(directory, '.' + randomUUID() + '.tmp');
      try {
        const handle = await open(temp, 'wx', 0o600);
        try {
          await handle.writeFile(digest + '\n');
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          await link(temp, file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          return (await readFile(file)) === digest + '\n' ? 'previous' : 'blocked';
        }
        await dir.sync();
        return 'claimed';
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    } finally {
      await dir.close();
    }
  } catch {
    return 'blocked';
  }
}

/** Queue receipt only, not a passed native stage run. Use the same exact dispatch digest on recovery. */
export async function hotfixStageDispatchRun(
  directory: string,
  receipt: HotfixStageReceipt,
  digest: string,
  runId?: string,
): Promise<string | null> {
  const valid = (id: string) => /^[1-9][0-9]{0,15}$/.test(id) && Number.isSafeInteger(Number(id));
  try {
    if (encodeHotfixStageDispatch(receipt)?.receipt_digest !== digest) return null;
    const base = slot(directory, receipt.binding.repository, receipt.pullNumber) + '.dispatch';
    const dir = await privateDir(directory);
    try {
      if ((await readFile(base)) !== digest + '\n') return null;
      if (runId !== undefined) {
        if (!valid(runId)) return null;
        const out = await open(base + '.run', 'wx', 0o600);
        try {
          await out.writeFile(digest + '\n' + runId + '\n');
          await out.sync();
        } finally {
          await out.close();
        }
        await dir.sync();
      }
      const [storedDigest, id, newline, extra] = (await readFile(base + '.run')).split('\n');
      return storedDigest === digest && valid(id) && newline === '' && extra === undefined ? id : null;
    } finally {
      await dir.close();
    }
  } catch {
    return null;
  }
}
